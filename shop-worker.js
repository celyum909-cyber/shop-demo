// Shop template — backend (Cloudflare Worker, free plan)
//
// One copy of this Worker runs each shop. It:
//   GET  /store            -> this week's drop, sale prices, member discount, product list (public)
//   POST /join             -> adds a customer to the member list; returns the phone's member key
//   POST /join/verify      -> Pro rewards: the emailed code that brings a member's card to a new phone
//   POST /rewards          -> Pro rewards: the member's punch card, brought up to date from paid orders
//   POST /rewards/claim    -> Pro rewards: staff mark a full card as claimed
//   POST /checkout         -> builds a Stripe checkout page from the cart and returns its address
//                             (max 5 checkouts an hour per shopper, 30 per network)
//   POST /login            -> checks the owner password; says if they still need to pick their own
//   POST /admin/password   -> sets the owner's own password (first sign-in) or changes it
//   POST /admin/settings   -> saves the drop, sale prices and member discount (password required)
//   GET  /admin/members    -> the member list (password required)
//   POST /admin/member/remove -> deletes one member and their punch card, e.g. when they ask
//   GET  /admin/stats      -> sales numbers for the owner, read from Stripe (password required)
//   GET  /admin/orders     -> Pro: paid orders from the last 30 days, with ready / done status
//   POST /admin/orders/status -> Pro: marks an order new, ready or done (body: id, status)
//   POST /admin/photo      -> uploads or removes a product photo (password required)
//   GET  /photo/<id>       -> a product photo (public)
//
// Free tier, Pro subscription and Stripe Connect (owner app):
//   GET  /admin/plan       -> free/pro status and sign-up details (password required)
//   POST /admin/terms      -> records that the owner agreed to the terms (password required)
//   POST /admin/plan/checkout -> "Upgrade to Pro": saves sign-up details, returns a Stripe page for
//                             a monthly Pro subscription
//   POST /admin/plan/confirm  -> after paying: checks with Stripe, then turns Pro on
//   POST /admin/plan/cancel   -> cancels Pro at the end of the current billing period
//   POST /admin/payments/session -> creates the shop's own Stripe account (first time) and opens
//                             Stripe's sign-up form inside the owner app
//   GET  /admin/payments/status  -> asks Stripe whether the shop can take card payments yet
// Mars only (X-Mars-Password header):
//   GET  /mars/plan        -> this shop's plan record and state
//   POST /mars/activate    -> turns the free tier on for this shop (body: name, business, email, phone)
//   POST /mars/owner-password/reset -> clears the owner's own password so the setup code works again
//   POST /mars/plan        -> sets Pro by hand, e.g. { "pro": true, "proCurrentPeriodEnd": "2027-12-02" }
//                             for a cash payment, or { "pro": false } to turn it off
//
// Every order that goes through a shop's connected Stripe account carries a small processing cut
// (Stripe's own application_fee_amount), taken automatically out of the charge before the rest
// settles to the shop's bank. That cut is what pays for the free tier. A shop on Pro pays a lower
// cut (PRO_FEE_PERCENT, 0 by default) instead of the free-tier cut (FREE_FEE_PERCENT).
//
// A shop with no plan record at all (never activated by Mars) works exactly as before: checkout
// uses STRIPE_SECRET_KEY directly, with no connected account and no cut.
//
// Products and regular prices are read from the shop's own page (the "shop-config" block in
// shop.html), so prices only ever live in one place and customers can't change what they pay.
//
// Cloudflare settings this Worker needs (Settings → Bindings / Variables and Secrets):
//   SHOP               KV namespace binding (variable name exactly SHOP)
//   ADMIN_PASSWORD     Secret — the owner's one-time setup code. They sign in with it once and pick their
//                      own password (stored hashed in KV); after that the setup code stops working.
//   STRIPE_SECRET_KEY  Secret — sk_test_... while practicing, sk_live_... for real orders
//   SITE_URL           Text   — the full address of shop.html, e.g. https://yourshop.com/shop.html
// For the free tier, Pro subscription and Stripe Connect (only needed once Mars activates a shop):
//   STRIPE_SECRET_KEY  becomes Mars's own key (the same in every shop's Worker), with Connect switched on
//   STRIPE_PUBLISHABLE_KEY Text — Mars's pk_test_... / pk_live_... (shows Stripe's sign-up form in the app)
//   MARS_PASSWORD      Secret — only Mars uses it, to activate a shop (different from ADMIN_PASSWORD)
//   PRO_PRICE          Text   — optional: what Pro costs per month in dollars (39 if not set)
//   FREE_FEE_PERCENT   Text   — optional: the free-tier processing cut, as a percent (0.5 if not set)
//   PRO_FEE_PERCENT    Text   — optional: the Pro processing cut, as a percent (0 if not set)

const LIMITS = { title: 80, note: 160, name: 40, email: 120, phone: 30 };
// Photos: one per product (a new upload replaces the old one), JPG/PNG/WebP only,
// 2 MB max each. owner.html shrinks photos to about 1200 px before sending, so most are 100-300 KB.
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
// Checkout limits, to stop spam and bots. A shopper is one phone (a random id the shop page keeps)
// on one network. A whole network (e.g. a store's guest Wi-Fi) gets a higher cap, so many real
// customers on the same Wi-Fi aren't blocked, but a bot faking new phone ids still is.
const CHECKOUTS_PER_SHOPPER_PER_HOUR = 5;
const CHECKOUTS_PER_NETWORK_PER_HOUR = 30;
// Free tier and Pro subscription
const DAY = 864e5;
const DEFAULT_PRO_PRICE = 39; // dollars/month; a PRO_PRICE setting on the Worker overrides it
const DEFAULT_FREE_FEE_PERCENT = 0.5; // a FREE_FEE_PERCENT setting on the Worker overrides it
const DEFAULT_PRO_FEE_PERCENT = 0; // a PRO_FEE_PERCENT setting on the Worker overrides it
const PRO_RENEW_WARN_DAYS = 7;
const PRO_RECHECK_MS = 5 * 60e3; // how often to re-ask Stripe whether a Pro subscription is still active

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (!env.API_BASE) env = { ...env, API_BASE: url.origin }; // used for unsubscribe links
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

    try {
      if (!env.SHOP) return json({ error: 'KV namespace "SHOP" is not bound to this Worker.' }, 500);
      const GET = request.method === 'GET', POST = request.method === 'POST';

      if (GET && path === '/store') {
        const [settings, cfg, plan] = await Promise.all([getSettings(env), loadConfig(env).catch(() => null), getPlan(env).then(p => refreshPayments(env, p)).then(p => refreshPro(env, p))]);
        const products = cfg ? cfg.products.map(p => ({ id: p.id, name: p.name, category: p.category, price: p.price })) : [];
        return json({ ...settings, memberPercent: settings.memberPercent ?? cfg?.members?.percentOff ?? 0, store: cfg ? { name: cfg.store?.name, brandColor: cfg.store?.brandColor } : null, products, ordering: ordering(plan), cardsSynced: !!cfg && cardsSyncedFor(cfg, plan) }, 200, { 'Cache-Control': 'no-store' });
      }

      if (POST && path === '/join') {
        const b = await request.json().catch(() => ({}));
        const name = clean(b.name, LIMITS.name), email = clean(b.email, LIMITS.email).toLowerCase(), phone = clean(b.phone, LIMITS.phone);
        if (!name) return json({ error: 'Please add your first name' }, 400);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'Please check your email address' }, 400);
        const key = 'member:' + email, existing = await env.SHOP.get(key, 'json');
        // One membership per email: joining again with the same email just signs this phone in.
        // Each member has a private key (token). A phone holding it can see and use the member's
        // punch card. A brand-new member, or one who joined before cards were synced, gets it here.
        const token = existing?.token || randomToken();
        await env.SHOP.put(key, JSON.stringify({ ...(existing || {}), name, email, phone: phone || existing?.phone || '', since: existing?.since || Date.now(), token }));
        if (!existing?.token) return json({ ok: true, existing: !!existing, token });
        // Already a member with a key on another phone. Where cards are synced and email works, this
        // phone proves it's them with a code sent to that email; otherwise it gets the key as before.
        const [cfg, plan] = await Promise.all([loadConfig(env), getPlan(env).then(p => refreshPro(env, p))]);
        if (cardsSyncedFor(cfg, plan) && env.RESEND_API_KEY) {
          const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
          await env.SHOP.put('verify:' + email, JSON.stringify({ code: await sha256(code), tries: 0 }), { expirationTtl: 15 * 60 });
          await sendMail(env, cfg, { to: email, subject: `Your ${cfg.store?.name || 'shop'} code: ${code}`, html: `<p>Hi ${escHtml(name)},</p><p>Here's your code to bring your rewards card to your new phone:</p><p style="font-size:28px;font-weight:800;letter-spacing:6px">${code}</p><p>It works for 15 minutes. If you didn't ask for it, you can ignore this email.</p>` });
          return json({ ok: true, existing: true, verify: true });
        }
        return json({ ok: true, existing: true, token });
      }

      if (POST && path === '/join/verify') {
        const b = await request.json().catch(() => ({}));
        const email = clean(b.email, LIMITS.email).toLowerCase(), code = clean(String(b.code ?? ''), 10).replace(/\D/g, '');
        const v = email && await env.SHOP.get('verify:' + email, 'json');
        if (!v) return json({ error: 'That code has expired. Join again to get a new one' }, 400);
        if (v.tries >= 5) return json({ error: 'Too many tries. Join again to get a new code' }, 429);
        if (!(await sameText(await sha256(code), v.code))) {
          await env.SHOP.put('verify:' + email, JSON.stringify({ ...v, tries: v.tries + 1 }), { expirationTtl: 15 * 60 });
          return json({ error: 'That code is not right. Check the email and try again' }, 400);
        }
        await env.SHOP.delete('verify:' + email);
        const m = await env.SHOP.get('member:' + email, 'json');
        if (!m?.token) return json({ error: 'Please join again' }, 400);
        return json({ ok: true, token: m.token });
      }

      // Pro: the member's punch card, kept here so it follows them to a new phone.
      if (POST && (path === '/rewards' || path === '/rewards/claim')) {
        const b = await request.json().catch(() => ({}));
        const email = clean(b.email, LIMITS.email).toLowerCase();
        const [cfg, plan] = await Promise.all([loadConfig(env), getPlan(env).then(p => refreshPro(env, p))]);
        if (!cardsSyncedFor(cfg, plan)) return json({ synced: false });
        const m = email && await env.SHOP.get('member:' + email, 'json');
        if (!m?.token || !(await sameText(String(b.token || ''), m.token))) return json({ error: 'Please join again on this phone', rejoin: true }, 403);
        let card = await getCard(env, email, cfg, b.local);
        if (path === '/rewards/claim') {
          const P = cfg.rewards.punches || 10;
          if (card.earned - card.claimed * P < P) return json({ error: 'This card is not full yet', card: cardView(card, cfg) }, 400);
          card = { ...card, claimed: card.claimed + 1, claims: [{ at: Date.now() }, ...(card.claims || [])].slice(0, 50) };
          await env.SHOP.put('card:' + email, JSON.stringify(card));
          return json({ synced: true, card: cardView(card, cfg) });
        }
        card = await syncCard(env, email, cfg, plan, card);
        return json({ synced: true, card: cardView(card, cfg) });
      }

      if (POST && path === '/checkout') return checkout(request, env, ctx);

      // ----- Free tier, Pro subscription and Stripe Connect -----
      if (path.startsWith('/mars/')) {
        if (!(await checkMars(request, env))) return json({ error: 'Wrong Mars password' }, 401);
        const plan = await getPlan(env);
        if (GET && path === '/mars/plan') return json({ plan, ...planState(plan), ownerPasswordSet: !!(await env.SHOP.get(OWNER_PASS_KEY)) }, 200, { 'Cache-Control': 'no-store' });
        if (POST && path === '/mars/owner-password/reset') {
          await env.SHOP.delete(OWNER_PASS_KEY);
          return json({ plan, ...planState(plan), ownerPasswordSet: false });
        }
        if (POST && path === '/mars/activate') {
          const b = await request.json().catch(() => ({}));
          if (plan?.activatedAt && !b.restart) return json({ error: 'This shop is already active', plan, ...planState(plan) }, 409);
          const now = Date.now();
          const next = { ...(plan || {}), activatedAt: now, signup: signupFrom(b, plan?.signup) };
          await putPlan(env, next);
          return json({ ok: true, plan: next, ...planState(next) });
        }
        if (POST && path === '/mars/plan') {
          if (!plan?.activatedAt) return json({ error: 'Activate this shop first' }, 400);
          const b = await request.json().catch(() => ({})), next = { ...plan };
          if ('pro' in b) next.pro = !!b.pro;
          if ('proCurrentPeriodEnd' in b) {
            if (b.proCurrentPeriodEnd === null || b.proCurrentPeriodEnd === '') delete next.proCurrentPeriodEnd;
            else {
              if (!/^\d{4}-\d{2}-\d{2}$/.test(b.proCurrentPeriodEnd)) return json({ error: 'proCurrentPeriodEnd must look like 2027-12-02' }, 400);
              next.proCurrentPeriodEnd = Date.parse(b.proCurrentPeriodEnd + 'T23:59:59Z');
            }
          }
          next.proCheckedAt = Date.now(); // a hand-set status sticks until the next scheduled recheck
          await putPlan(env, next);
          return json({ ok: true, plan: next, ...planState(next) });
        }
        return json({ error: 'Not found' }, 404);
      }

      if (path === '/admin/plan' || path === '/admin/terms' || path.startsWith('/admin/plan/') || path.startsWith('/admin/payments/')) {
        if (!(await checkPassword(request, env))) return denied();
        let plan = await getPlan(env);
        if (GET && path === '/admin/plan') { plan = await refreshPro(env, plan); return json(planForOwner(plan, env), 200, { 'Cache-Control': 'no-store' }) }
        if (!plan?.activatedAt) return json({ error: 'This shop has no plan yet' }, 400);

        if (POST && path === '/admin/terms') {
          const b = await request.json().catch(() => ({}));
          if (b.agree !== true) return json({ error: 'Please tick the box to agree' }, 400);
          const next = { ...plan, termsAgreedAt: plan.termsAgreedAt || Date.now() };
          await putPlan(env, next);
          return json(planForOwner(next, env));
        }

        if (POST && path === '/admin/plan/checkout') {
          const priceCents = Math.round(proPrice(env) * 100);
          if (!(priceCents > 0) || !env.STRIPE_SECRET_KEY || !env.SITE_URL) return json({ error: 'Upgrading to Pro is not set up yet. Please contact Mars.' }, 500);
          const b = await request.json().catch(() => ({}));
          const signup = signupFrom(b, plan.signup || {});
          if (!signup.name) return json({ error: 'Please add your name' }, 400);
          if (!signup.business) return json({ error: 'Please add your business name' }, 400);
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(signup.email)) return json({ error: 'Please check your email address' }, 400);
          if (b.agree !== true) return json({ error: 'Please tick the box to agree to the Pro terms' }, 400);
          const back = sameSite(b.returnUrl, env.SITE_URL);
          if (!back) return json({ error: 'Bad return address' }, 400);
          await putPlan(env, { ...plan, signup });
          const form = new URLSearchParams();
          form.set('mode', 'subscription');
          form.set('line_items[0][price_data][currency]', 'usd');
          form.set('line_items[0][price_data][unit_amount]', String(priceCents));
          form.set('line_items[0][price_data][recurring][interval]', 'month');
          form.set('line_items[0][price_data][product_data][name]', 'Shop app: Pro plan');
          form.set('line_items[0][price_data][product_data][description]', signup.business);
          form.set('line_items[0][quantity]', '1');
          form.set('customer_email', signup.email);
          form.set('metadata[kind]', 'shop-pro');
          form.set('metadata[site]', env.SITE_URL);
          form.set('metadata[business]', signup.business);
          form.set('success_url', back + '?plan=pro&session={CHECKOUT_SESSION_ID}');
          form.set('cancel_url', back + '?plan=cancel');
          // Mars's own Stripe account (no Stripe-Account header), so the Pro fee goes to Mars.
          const session = await stripe(env, '/checkout/sessions', { form });
          return json({ url: session.url });
        }

        if (POST && path === '/admin/plan/confirm') {
          const b = await request.json().catch(() => ({}));
          const id = typeof b.session === 'string' ? b.session : '';
          if (!/^cs_[\w]{8,200}$/.test(id)) return json({ error: 'Bad payment reference' }, 400);
          if (plan.proSubscriptionId && (plan.confirmedSessions || []).includes(id)) return json(planForOwner(plan, env));
          const s = await stripe(env, '/checkout/sessions/' + id + '?expand[]=subscription');
          if (s.metadata?.kind !== 'shop-pro' || s.metadata?.site !== env.SITE_URL) return json({ error: 'That payment is not for this shop' }, 400);
          if (s.status !== 'complete') return json({ error: 'The payment has not gone through yet. Please try again in a minute.' }, 409);
          const sub = s.subscription;
          const next = {
            ...plan, pro: true, proSubscriptionId: sub?.id || plan.proSubscriptionId,
            proCurrentPeriodEnd: sub?.current_period_end ? sub.current_period_end * 1000 : plan.proCurrentPeriodEnd,
            proCheckedAt: Date.now(),
            confirmedSessions: [...(plan.confirmedSessions || []), id].slice(-20),
          };
          await putPlan(env, next);
          return json({ ...planForOwner(next, env), justPaid: true });
        }

        if (POST && path === '/admin/plan/cancel') {
          if (!plan.pro || !plan.proSubscriptionId) return json({ error: 'There is no active Pro subscription to cancel' }, 400);
          await stripe(env, '/subscriptions/' + plan.proSubscriptionId, { form: new URLSearchParams({ cancel_at_period_end: 'true' }) });
          const next = { ...plan, proCheckedAt: 0 }; // force the next load to re-ask Stripe for the current status
          await putPlan(env, next);
          return json(planForOwner(next, env));
        }

        if (POST && path === '/admin/payments/session') {
          if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PUBLISHABLE_KEY) return json({ error: 'Payments set-up is not ready yet. Please contact Mars.' }, 500);
          let account = plan.account;
          if (!account) {
            // The shop gets its own full Stripe account (Accounts v2) and pays Stripe's fees itself;
            // Stripe collects the sign-up details and carries losses. Mars pays no Connect fees for it.
            const body = {
              identity: { country: 'us' },
              dashboard: 'full',
              defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } },
              configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
              metadata: { site: env.SITE_URL },
            };
            if (plan.signup?.email) body.contact_email = plan.signup.email;
            if (plan.signup?.business) body.display_name = String(plan.signup.business).slice(0, 100);
            const acct = await stripeV2(env, '/core/accounts', body);
            account = acct.id;
            await putPlan(env, { ...plan, account });
          }
          const form = new URLSearchParams();
          form.set('account', account);
          form.set('components[account_onboarding][enabled]', 'true');
          const sess = await stripe(env, '/account_sessions', { form });
          return json({ clientSecret: sess.client_secret, publishableKey: env.STRIPE_PUBLISHABLE_KEY });
        }

        if (GET && path === '/admin/payments/status') {
          if (!plan.account) return json({ connected: false, on: false });
          const a = await accountStatus(env, plan.account);
          const due = [...(a.requirements?.currently_due || []), ...(a.requirements?.past_due || [])];
          const on = !!a.charges_enabled;
          if (on !== !!plan.paymentsOn) await putPlan(env, { ...plan, paymentsOn: on });
          return json({ connected: true, on, submitted: !!a.details_submitted, needsMore: due.length > 0, payouts: !!a.payouts_enabled, pending: !!a.requirements?.pending_verification?.length }, 200, { 'Cache-Control': 'no-store' });
        }
        return json({ error: 'Not found' }, 404);
      }

      if (GET && path.startsWith('/photo/')) {
        const id = decodeURIComponent(path.slice(7));
        if (!/^[\w-]{1,60}$/.test(id)) return json({ error: 'Not found' }, 404);
        // Serve from Cloudflare's cache when possible, so repeat views don't use up KV reads.
        const cache = typeof caches !== 'undefined' ? caches.default : null;
        const hit = cache && await cache.match(request);
        if (hit) return hit;
        const { value, metadata } = await env.SHOP.getWithMetadata('photo:' + id, 'arrayBuffer');
        if (!value) return new Response('No photo', { status: 404, headers: cors() });
        // the app adds ?v=<upload time>, so a new photo shows right away
        const res = new Response(value, { headers: { ...cors(), 'Content-Type': metadata?.type || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' } });
        if (cache && url.searchParams.get('v')) ctx?.waitUntil(cache.put(request, res.clone()));
        return res;
      }

      // Self-serve shops: the owner edits their shop details and products (kept in KV).
      if (env.TENANT && GET && path === '/admin/catalog') {
        if (!(await checkPassword(request, env))) return denied();
        return json(await loadConfig(env), 200, { 'Cache-Control': 'no-store' });
      }
      if (env.TENANT && POST && path === '/admin/catalog') {
        if (!(await checkPassword(request, env))) return denied();
        const b = await request.json().catch(() => null);
        if (!b) return json({ error: 'Bad request' }, 400);
        const cur = await loadConfig(env);
        const next = cleanCatalog(b, cur);
        if (next.error) return json({ error: next.error }, 400);
        await env.SHOP.put('config', JSON.stringify(next));
        tenantCache.set(env.TENANT, { cfg: next, at: Date.now() });
        return json(next);
      }

      // Self-serve shops: the owner's logo becomes the shop's home-screen icon. The owner app
      // draws it into square PNGs on the phone (512, maskable 512, 192, 180) and sends them here.
      if (env.TENANT && POST && path === '/admin/logo') {
        if (!(await checkPassword(request, env))) return denied();
        const form = await request.formData().catch(() => null);
        if (!form) return json({ error: 'Bad request' }, 400);
        const cur = await loadConfig(env);
        const sizes = ['512', 'maskable', '192', '180'];
        let logo = '';
        if (form.get('remove') === '1') {
          await Promise.all(sizes.map(k => env.SHOP.delete('logo:' + k)));
        } else {
          const files = sizes.map(k => form.get(k));
          if (files.some(f => !f || typeof f !== 'object' || !f.size)) return json({ error: 'The logo did not come through. Try again.' }, 400);
          if (files.some(f => f.size > 1024 * 1024 || f.type !== 'image/png')) return json({ error: 'That logo is too big. Try a smaller picture.' }, 400);
          await Promise.all(sizes.map(async (k, i) => env.SHOP.put('logo:' + k, await files[i].arrayBuffer())));
          logo = 'icon-512.png?v=' + Date.now();
        }
        const next = { ...cur, store: { ...cur.store, logo } };
        await env.SHOP.put('config', JSON.stringify(next));
        tenantCache.set(env.TENANT, { cfg: next, at: Date.now() });
        return json(next);
      }

      if (POST && path === '/admin/photo') {
        if (!(await checkPassword(request, env))) return denied();
        const form = await request.formData();
        const id = String(form.get('id') || '');
        const cfg = await loadConfig(env);
        if (!cfg.products.some(p => p.id === id)) return json({ error: 'Unknown product' }, 400);
        const settings = await getSettings(env), photos = { ...(settings.photos || {}) };
        if (form.get('remove') === '1') {
          await env.SHOP.delete('photo:' + id);
          delete photos[id];
        } else {
          const file = form.get('image');
          if (!file || typeof file !== 'object' || !file.size) return json({ error: 'No photo was sent' }, 400);
          if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return json({ error: 'Photo must be JPG, PNG or WebP' }, 400);
          if (file.size > MAX_PHOTO_BYTES) return json({ error: 'Photo is too large (2 MB max)' }, 400);
          await env.SHOP.put('photo:' + id, await file.arrayBuffer(), { metadata: { type: file.type } });
          photos[id] = Date.now();
        }
        const next = { ...(await getSettings(env)), photos, updated: Date.now() };
        await env.SHOP.put('settings', JSON.stringify(next));
        return json({ ok: true, photos });
      }

      if (POST && path === '/login') {
        const r = await passwordCheck(request, env);
        if (!r.ok) return denied();
        return json({ ok: true, mustSetPassword: r.setupCode });
      }

      // The owner picks their own password (first sign-in with the setup code), or changes it later.
      if (POST && path === '/admin/password') {
        if (!(await checkPassword(request, env))) return denied();
        const b = await request.json().catch(() => ({}));
        const next = typeof b.newPassword === 'string' ? b.newPassword : '';
        if (next.length < 8) return json({ error: 'Use at least 8 characters' }, 400);
        if (next.length > 200) return json({ error: 'That password is too long' }, 400);
        if (env.ADMIN_PASSWORD && await sameText(next, env.ADMIN_PASSWORD)) return json({ error: "Pick a password that's different from your setup code" }, 400);
        await saveOwnerPassword(env, next);
        return json({ ok: true });
      }

      if (POST && path === '/admin/settings') {
        if (!(await checkPassword(request, env))) return denied();
        const b = await request.json().catch(() => null);
        if (!b) return json({ error: 'Bad request' }, 400);
        const cfg = await loadConfig(env);
        const byId = Object.fromEntries(cfg.products.map(p => [p.id, p]));
        const current = await getSettings(env), next = { ...current };

        if ('drop' in b) {
          if (!b.drop) next.drop = null;
          else {
            const d = b.drop, p = byId[d.id], price = Number(d.price);
            if (!p) return json({ error: 'Pick a product for the drop' }, 400);
            if (!(price > 0 && price < p.price)) return json({ error: `Drop price must be below the regular price (${p.price})` }, 400);
            if (d.ends && !/^\d{4}-\d{2}-\d{2}$/.test(d.ends)) return json({ error: 'End date looks wrong' }, 400);
            next.drop = { id: p.id, price: round2(price), title: clean(d.title, LIMITS.title), note: clean(d.note, LIMITS.note), ends: d.ends || '', membersOnly: !!d.membersOnly };
          }
        }
        if ('sales' in b) {
          const sales = {};
          for (const [id, v] of Object.entries(b.sales || {})) {
            const p = byId[id], price = Number(v);
            if (!p || !(price > 0)) continue;
            if (price >= p.price) return json({ error: `${p.name}: sale price must be below ${p.price}` }, 400);
            sales[id] = round2(price);
          }
          next.sales = sales;
        }
        if ('memberPercent' in b) {
          const pct = Number(b.memberPercent);
          if (!(pct >= 0 && pct <= 50)) return json({ error: 'Member discount must be between 0 and 50%' }, 400);
          next.memberPercent = Math.round(pct);
        }
        next.updated = Date.now();
        await env.SHOP.put('settings', JSON.stringify(next));
        return json({ ok: true, settings: next });
      }

      // Pro: the order list. Orders are read from Stripe; only their status (ready / done) is kept here.
      if (GET && path === '/admin/orders') {
        if (!(await checkPassword(request, env))) return denied();
        const gate = await proGate(env); if (gate) return gate;
        return json(await listOrders(env), 200, { 'Cache-Control': 'no-store' });
      }
      if (POST && path === '/admin/orders/status') {
        if (!(await checkPassword(request, env))) return denied();
        const gate = await proGate(env); if (gate) return gate;
        const b = await request.json().catch(() => ({}));
        const id = typeof b.id === 'string' && /^cs_[A-Za-z0-9_]{10,200}$/.test(b.id) ? b.id : '';
        const status = ['new', 'ready', 'done'].includes(b.status) ? b.status : '';
        if (!id || !status) return json({ error: 'Bad request' }, 400);
        const all = (await env.SHOP.get(ORDER_STATUS_KEY, 'json')) || {};
        const prev = all[id];
        if (status === 'new') delete all[id]; else all[id] = { status, at: Date.now(), emailed: prev?.emailed || [] };
        // Pro: tell the customer by email (once per status) when their order is ready or shipped.
        let emailed = false, emailNote = '';
        if (status !== 'new' && env.RESEND_API_KEY && b.notify !== false && !all[id].emailed.includes(status)) {
          try { emailed = await emailOrderStatus(env, id, status); if (emailed) all[id].emailed = [...all[id].emailed, status] }
          catch (e) { emailNote = 'Status saved, but the email to the customer did not send: ' + e.message }
        }
        // Keep the newest 500 so the record never grows without limit.
        const kept = Object.fromEntries(Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 500));
        await env.SHOP.put(ORDER_STATUS_KEY, JSON.stringify(kept));
        return json({ ok: true, id, status: kept[id]?.status || 'new', at: kept[id]?.at || null, emailed, emailNote });
      }

      if (GET && path === '/admin/stats') {
        if (!(await checkPassword(request, env))) return denied();
        return json(await salesStats(env, url), 200, { 'Cache-Control': 'no-store' });
      }

      if (POST && path === '/admin/member/remove') {
        if (!(await checkPassword(request, env))) return denied();
        const b = await request.json().catch(() => ({}));
        const email = clean(b.email, LIMITS.email).toLowerCase();
        if (!email) return json({ error: 'No email given' }, 400);
        await Promise.all([env.SHOP.delete('member:' + email), env.SHOP.delete('card:' + email), env.SHOP.delete('verify:' + email)]);
        return json({ ok: true });
      }

      // Pro: email every member who hasn't unsubscribed. One message a day per shop.
      if (POST && path === '/admin/members/message') {
        if (!(await checkPassword(request, env))) return denied();
        const gate = await proGate(env); if (gate) return gate;
        if (!env.RESEND_API_KEY) return json({ error: 'Email is not set up yet. Please contact Mars.' }, 503);
        const b = await request.json().catch(() => ({}));
        const subject = clean(b.subject, 120), message = typeof b.message === 'string' ? b.message.trim().slice(0, 4000) : '';
        if (!subject || !message) return json({ error: 'Add a subject and a message' }, 400);
        const today = new Date().toISOString().slice(0, 10);
        if (!b.test && (await env.SHOP.get('msg:last')) === today) return json({ error: 'You can send one message to members a day. Try again tomorrow.' }, 429);
        const cfg = await loadConfig(env);
        const members = (await allMembers(env)).filter(m => !m.optOut);
        const list = b.test ? [{ email: cfg.store?.email, name: 'Test' }].filter(m => m.email) : members;
        if (!list.length) return json({ error: b.test ? 'Add your email under Shop details to send yourself a test.' : 'No members to send to yet' }, 400);
        let sent = 0;
        for (let i = 0; i < list.length; i += 100) {
          const batch = await Promise.all(list.slice(i, i + 100).map(async m => {
            const unsub = await unsubscribeLink(env, m.email);
            return mailBody(env, cfg, { to: m.email, subject: (b.test ? '[Test] ' : '') + subject, unsub,
              html: `<p>Hi ${escHtml(m.name || 'there')},</p>${message.split(/\n{2,}/).map(p => `<p>${escHtml(p).replace(/\n/g, '<br>')}</p>`).join('')}<p><a href="${escHtml(env.SITE_URL || '')}" style="color:${escHtml(cfg.store?.brandColor || '#072448')};font-weight:700">Open ${escHtml(cfg.store?.name || 'the shop')}</a></p>` });
          }));
          await resend(env, '/emails/batch', batch);
          sent += batch.length;
        }
        if (!b.test) await env.SHOP.put('msg:last', today, { expirationTtl: 60 * 60 * 30 });
        return json({ ok: true, sent });
      }
      // Public: the unsubscribe link at the bottom of every member email.
      if ((GET || POST) && path === '/unsubscribe') { // POST = the email app's one-click unsubscribe
        const email = (url.searchParams.get('e') || '').toLowerCase(), tok = url.searchParams.get('t') || '';
        const ok = email && await sameText(tok, await unsubscribeToken(env, email));
        if (ok) { const m = await env.SHOP.get('member:' + email, 'json'); if (m) await env.SHOP.put('member:' + email, JSON.stringify({ ...m, optOut: Date.now() })) }
        const cfg = await loadConfig(env).catch(() => ({}));
        return new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title><body style="font-family:system-ui;max-width:480px;margin:60px auto;padding:0 20px;text-align:center"><h1 style="font-size:22px">${ok ? "You're unsubscribed" : 'That link has expired'}</h1><p>${ok ? `You won't get member emails from ${escHtml(cfg.store?.name || 'this shop')} anymore. You're still a member, and your member prices still work.` : 'Please use the newest link from one of our emails.'}</p>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }

      if (GET && path === '/admin/members') {
        if (!(await checkPassword(request, env))) return denied();
        const members = [];
        let cursor;
        do {
          const page = await env.SHOP.list({ prefix: 'member:', cursor });
          const vals = await Promise.all(page.keys.map(k => env.SHOP.get(k.name, 'json')));
          members.push(...vals.filter(Boolean));
          cursor = page.list_complete ? null : page.cursor;
        } while (cursor);
        members.sort((a, b) => (b.since || 0) - (a.since || 0));
        // Pro rewards: each member's punches and claims, for the owner app. Member keys never leave.
        const [cfg, plan] = await Promise.all([loadConfig(env).catch(() => null), getPlan(env)]);
        const synced = !!cfg && cardsSyncedFor(cfg, plan);
        const cards = synced ? await Promise.all(members.map(m => env.SHOP.get('card:' + m.email, 'json'))) : [];
        const out = members.map(({ token, ...m }, i) => cards[i] ? { ...m, card: cardView(cards[i], cfg) } : m);
        return json({ count: out.length, members: out, cardsSynced: synced, punches: cfg?.rewards?.punches || 10 }, 200, { 'Cache-Control': 'no-store' });
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      if (err && err.stripe) return json({ error: 'Stripe: ' + err.message }, 502);
      return json({ error: 'Server error', detail: String(err && err.message || err) }, 500);
    }
  },
};

// ---------- Checkout ----------
async function checkout(request, env, ctx) {
  if (!env.STRIPE_SECRET_KEY || !env.SITE_URL) return json({ error: 'Checkout is not set up yet' }, 500);
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'Bad request' }, 400);
  let [cfg, settings, plan] = await Promise.all([loadConfig(env), getSettings(env), getPlan(env)]);
  plan = await refreshPayments(env, plan);
  plan = await refreshPro(env, plan);
  // Once Mars activates a shop, card payments go to the shop's own Stripe account.
  const open = ordering(plan);
  if (open === 'setup') return json({ error: 'This shop is still setting up card payments, please check back soon', ordering: open }, 403);
  const account = plan?.activatedAt ? plan.account : '';
  const byId = Object.fromEntries(cfg.products.map(p => [p.id, p]));
  const memberPercent = settings.memberPercent ?? cfg.members?.percentOff ?? 0;

  // A member discount only applies if the email is really on the member list.
  let memberEmail = '';
  if (cfg.members?.enabled && typeof body.memberEmail === 'string' && body.memberEmail) {
    const email = body.memberEmail.trim().toLowerCase();
    if (await env.SHOP.get('member:' + email)) memberEmail = email;
  }

  const form = new URLSearchParams();
  let n = 0, totalCents = 0;
  for (const it of (Array.isArray(body.items) ? body.items.slice(0, 40) : [])) {
    const p = byId[it.id], qty = Math.floor(Number(it.qty)), sizes = p?.sizes?.length ? p.sizes : ['One size'];
    if (!p || !sizes.includes(it.size) || !(qty >= 1 && qty <= 20)) continue;
    const { price, why } = priceOf(p, settings, memberPercent, cfg, !!memberEmail);
    const unitCents = Math.round(price * 100);
    form.set(`line_items[${n}][price_data][currency]`, (cfg.store?.currency || 'usd').toLowerCase());
    form.set(`line_items[${n}][price_data][unit_amount]`, String(unitCents));
    form.set(`line_items[${n}][price_data][product_data][name]`, sizes.length > 1 ? `${p.name} (${it.size})` : p.name);
    const label = { sale: 'Sale price', drop: "This week's drop", member: 'Member price' }[why];
    if (label) form.set(`line_items[${n}][price_data][product_data][description]`, label);
    form.set(`line_items[${n}][quantity]`, String(qty));
    totalCents += unitCents * qty;
    n++;
  }
  if (!n) return json({ error: 'Your cart is empty' }, 400);

  // Spam limit: at most 5 checkouts an hour per shopper (and 30 per network).
  const limit = await checkoutLimit(request, env, body);
  if (limit) return json({ error: limit, limited: true }, 429);

  const ship = body.fulfilment === 'ship' && cfg.shipping?.enabled;
  const site = env.SITE_URL;
  const back = typeof body.returnUrl === 'string' && body.returnUrl.startsWith(site) ? body.returnUrl : site;
  form.set('mode', 'payment');
  // Physical goods: turn off Stripe Managed Payments (it's for digital products and requires tax codes).
  form.set('managed_payments[enabled]', 'false');
  form.set('success_url', `${back}?checkout=success&order={CHECKOUT_SESSION_ID}`);
  form.set('cancel_url', `${back}?checkout=cancel`);
  form.set('phone_number_collection[enabled]', 'true');
  if (memberEmail) form.set('customer_email', memberEmail);
  form.set('metadata[fulfilment]', ship ? 'ship' : 'pickup');
  form.set('metadata[member]', memberEmail ? 'yes' : 'no');
  form.set('payment_intent_data[description]', ship ? 'Order - SHIP' : 'Order - PICKUP IN STORE');
  if (ship) {
    const shipCents = Math.round(Number(cfg.shipping.flat || 0) * 100);
    totalCents += shipCents;
    form.set('shipping_address_collection[allowed_countries][0]', 'US');
    form.set('shipping_options[0][shipping_rate_data][type]', 'fixed_amount');
    form.set('shipping_options[0][shipping_rate_data][display_name]', 'Standard shipping');
    form.set('shipping_options[0][shipping_rate_data][fixed_amount][amount]', String(shipCents));
    form.set('shipping_options[0][shipping_rate_data][fixed_amount][currency]', (cfg.store?.currency || 'usd').toLowerCase());
  }

  // The processing cut: only on orders that go through a shop's own connected account, and only
  // once Mars has activated the shop. Free tier pays FREE_FEE_PERCENT, Pro pays PRO_FEE_PERCENT.
  if (account) {
    const feePercent = planState(plan).pro ? numEnv(env.PRO_FEE_PERCENT, DEFAULT_PRO_FEE_PERCENT) : numEnv(env.FREE_FEE_PERCENT, DEFAULT_FREE_FEE_PERCENT);
    const feeCents = Math.round(totalCents * feePercent / 100);
    if (feeCents > 0) form.set('payment_intent_data[application_fee_amount]', String(feeCents));
  }

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', ...(account ? { 'Stripe-Account': account } : {}) },
    body: form,
  });
  const session = await res.json();
  if (!res.ok) return json({ error: session?.error?.message || 'Stripe error' }, 502);
  // Count checkouts started per day, so the owner can see how many finish.
  const startedKey = 'stats:started:' + new Date().toISOString().slice(0, 10);
  const bump = Promise.all([
    env.SHOP.get(startedKey).then(v => env.SHOP.put(startedKey, String((Number(v) || 0) + 1), { expirationTtl: 400 * 86400 })),
    // Remember when counting began, so orders from before then don't skew the finish rate.
    env.SHOP.get('stats:since').then(v => v || env.SHOP.put('stats:since', String(Date.now()))),
  ]);
  if (ctx?.waitUntil) ctx.waitUntil(bump); else await bump;
  return json({ url: session.url });
}

// Counts checkouts per shopper and per network in the current hour. Returns an error message
// when a limit is reached, otherwise counts this checkout and returns ''.
// Counts are in KV (per shop on the multi-shop Worker) and vanish after 2 hours.
async function checkoutLimit(request, env, body) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const device = typeof body.device === 'string' && /^[\w-]{8,64}$/.test(body.device) ? body.device : 'none';
  const hour = new Date().toISOString().slice(0, 13);
  const netKey = `rl:checkout:net:${ip}:${hour}`, shopperKey = `rl:checkout:shopper:${ip}:${device}:${hour}`;
  const [net, shopper] = (await Promise.all([env.SHOP.get(netKey), env.SHOP.get(shopperKey)])).map(v => Number(v) || 0);
  if (shopper >= CHECKOUTS_PER_SHOPPER_PER_HOUR || net >= CHECKOUTS_PER_NETWORK_PER_HOUR)
    return 'Too many checkouts in the last hour. Please wait a little while and try again, or call the shop';
  const ttl = { expirationTtl: 2 * 3600 };
  await Promise.all([env.SHOP.put(netKey, String(net + 1), ttl), env.SHOP.put(shopperKey, String(shopper + 1), ttl)]);
  return '';
}

// Same rule as the app: the customer pays the single lowest price they qualify for. Deals don't stack.
function priceOf(p, settings, memberPercent, cfg, isMember) {
  let price = p.price, why = '';
  const sale = Number(settings.sales?.[p.id]);
  if (sale > 0 && sale < price) { price = sale; why = 'sale' }
  const d = settings.drop;
  const dropLive = d && d.id === p.id && d.price > 0 && (!d.ends || Date.now() <= new Date(d.ends + 'T23:59:59').getTime() + 14 * 3600e3);
  if (dropLive && (!d.membersOnly || isMember) && d.price < price) { price = d.price; why = 'drop' }
  if (isMember && cfg.members?.enabled) {
    const mp = p.memberPrice > 0 ? p.memberPrice : memberPercent > 0 ? round2(p.price * (1 - memberPercent / 100)) : Infinity;
    if (mp < price) { price = mp; why = 'member' }
  }
  return { price: round2(price), why };
}


// ---------- Owner sales numbers (read from Stripe, nothing extra to set up) ----------
// Only checkouts made by this shop app count (they carry metadata "fulfilment").
async function salesStats(env, url) {
  if (!env.STRIPE_SECRET_KEY) return { error: 'Stripe is not connected yet' };
  const plan = await getPlan(env), account = plan?.activatedAt ? plan.account : '';
  if (plan?.activatedAt && !account) return { error: 'Sales show here once card payments are set up' };
  const days = [7, 30, 90].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30;
  const tz = Math.max(-840, Math.min(840, Number(url.searchParams.get('tz')) || 0)); // owner's offset in minutes (from getTimezoneOffset)
  const dayOf = ms => new Date(ms - tz * 60000).toISOString().slice(0, 10);
  const now = Date.now();
  // Start at local midnight `days-1` days ago, so "7 days" means today plus the 6 days before.
  const todayStart = Date.parse(dayOf(now) + 'T00:00:00Z') + tz * 60000;
  const since = todayStart - (days - 1) * 86400000;

  const sessions = [];
  let after = '', pages = 0, livemode = null;
  while (pages < 10) {
    const q = new URLSearchParams({ status: 'complete', limit: '100', 'created[gte]': String(Math.floor(since / 1000)) });
    q.append('expand[]', 'data.line_items');
    if (after) q.set('starting_after', after);
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions?' + q, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(account ? { 'Stripe-Account': account } : {}) } });
    const page = await res.json();
    if (!res.ok) return { error: page?.error?.message || 'Could not read sales from Stripe' };
    for (const s of page.data) { livemode ??= s.livemode; if (s.metadata?.fulfilment && s.payment_status === 'paid') sessions.push(s) }
    pages++;
    if (!page.has_more || !page.data.length) break;
    after = page.data[page.data.length - 1].id;
  }

  const byDay = {};
  for (let t = since; t <= now; t += 86400000) byDay[dayOf(t)] = { date: dayOf(t), revenue: 0, orders: 0 };
  const products = {};
  let revenue = 0, items = 0, pickup = 0, ship = 0, memberOrders = 0, currency = 'usd';
  for (const s of sessions) {
    const total = (s.amount_total || 0) / 100;
    currency = s.currency || currency;
    revenue += total;
    const d = byDay[dayOf(s.created * 1000)]; if (d) { d.revenue += total; d.orders++ }
    if (s.metadata.fulfilment === 'ship') ship++; else pickup++;
    if (s.metadata.member === 'yes') memberOrders++;
    for (const li of s.line_items?.data || []) {
      const name = String(li.description || 'Item').replace(/\s*\([^)]*\)\s*$/, '');
      const p = products[name] ||= { name, units: 0, revenue: 0 };
      p.units += li.quantity || 0; p.revenue += (li.amount_total || 0) / 100; items += li.quantity || 0;
    }
  }

  // Checkouts started (counted by this Worker) and members who joined in the period.
  const dayKeys = Object.keys(byDay);
  const startedCounts = await Promise.all(dayKeys.map(k => env.SHOP.get('stats:started:' + k)));
  const started = startedCounts.reduce((a, v) => a + (Number(v) || 0), 0);
  // Orders placed after counting began: these are the ones the finish rate compares with "started".
  const trackSince = Number(await env.SHOP.get('stats:since')) || Infinity;
  const finished = sessions.filter(s => s.created * 1000 >= trackSince).length;
  let newMembers = 0, cursor;
  do {
    const page = await env.SHOP.list({ prefix: 'member:', cursor });
    const vals = await Promise.all(page.keys.map(k => env.SHOP.get(k.name, 'json')));
    newMembers += vals.filter(m => m && m.since >= since).length;
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);

  const r2 = n => Math.round(n * 100) / 100;
  return {
    days, currency, testMode: livemode === false, truncated: pages >= 10,
    revenue: r2(revenue), orders: sessions.length, items, avgOrder: sessions.length ? r2(revenue / sessions.length) : 0,
    pickup, ship, memberOrders, started, finished, newMembers,
    byDay: Object.values(byDay).map(d => ({ ...d, revenue: r2(d.revenue) })),
    top: Object.values(products).map(p => ({ ...p, revenue: r2(p.revenue) })).sort((a, b) => b.revenue - a.revenue).slice(0, 8),
  };
}

// ---------- Email (Resend). Everything here quietly does nothing until RESEND_API_KEY is set. ----------
const MAIL_DOMAIN_FROM = 'shops@celyumdigitalsolutions.com';
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function resend(env, path, body) {
  const res = await fetch('https://api.resend.com' + path, { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message || data?.error || `email error ${res.status}`);
  return data;
}
// One email from the shop: the shop's name as the sender, replies go to the shop's own email.
function mailBody(env, cfg, { to, subject, html, unsub }) {
  const S = cfg.store || {}, name = String(S.name || 'Shop').replace(/["<>]/g, '');
  const foot = `<hr style="border:0;border-top:1px solid #e1e5ec;margin:24px 0 12px"><p style="font-size:12px;color:#5f6b7a">${escHtml(S.name || '')}${S.address ? ' · ' + escHtml(S.address) : ''}${unsub ? `<br>You're getting this because you joined as a member. <a href="${escHtml(unsub)}" style="color:#5f6b7a">Unsubscribe</a>` : ''}</p>`;
  const msg = { from: `${name} <${env.MAIL_FROM || MAIL_DOMAIN_FROM}>`, to: [to], subject, html: `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#0e1a2b;max-width:560px">${html}${foot}</div>` };
  if (S.email) msg.reply_to = S.email;
  if (unsub) msg.headers = { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
  return msg;
}
async function sendMail(env, cfg, opts) { return resend(env, '/emails', mailBody(env, cfg, opts)) }
async function unsubscribeToken(env, email) {
  let secret = await env.SHOP.get('unsub-secret');
  if (!secret) { secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))); await env.SHOP.put('unsub-secret', secret) }
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(email.toLowerCase()));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c])).slice(0, 32);
}
async function unsubscribeLink(env, email) {
  const base = (env.API_BASE || '').replace(/\/+$/, '');
  return `${base}/unsubscribe?e=${encodeURIComponent(email)}&t=${await unsubscribeToken(env, email)}`;
}
async function allMembers(env) {
  const out = []; let cursor;
  do {
    const page = await env.SHOP.list({ prefix: 'member:', cursor });
    out.push(...(await Promise.all(page.keys.map(k => env.SHOP.get(k.name, 'json')))).filter(Boolean));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}
// "Your order is ready for pickup" / "Your order has shipped".
async function emailOrderStatus(env, id, status) {
  const plan = await getPlan(env), account = plan?.activatedAt ? plan.account : '';
  const sess = await stripe(env, '/checkout/sessions/' + id + '?expand[]=line_items', { account });
  const to = sess.customer_details?.email; if (!to) return false;
  const cfg = await loadConfig(env), S = cfg.store || {}, pickup = sess.metadata?.fulfilment !== 'ship';
  if (status === 'done' && pickup) return false; // picked up: nothing to tell them
  const items = (sess.line_items?.data || []).map(li => `<li>${li.quantity} × ${escHtml(li.description)}</li>`).join('');
  const first = escHtml((sess.customer_details?.name || '').split(' ')[0] || 'there');
  const subject = status === 'ready' ? `Your order from ${S.name} is ready for pickup` : `Your order from ${S.name} has shipped`;
  const where = pickup ? `<p><b>Pick it up at:</b> ${escHtml(S.address || S.name)}${S.hours ? `<br><b>Hours:</b> ${escHtml(S.hours)}` : ''}</p>` : '<p>It\'s on its way to the address you gave at checkout.</p>';
  await sendMail(env, cfg, { to, subject, html: `<p>Hi ${first},</p><p>${status === 'ready' ? 'Good news: your order is ready for pickup.' : 'Good news: your order is on its way.'}</p><ul>${items}</ul>${where}<p>Order #${escHtml(id.slice(-5).toUpperCase())}${S.phone ? ` · Questions? Call ${escHtml(S.phone)}` : ''}</p>` });
  return true;
}

// ---------- Pro: synced punch cards ----------
// On Pro (and on shops Mars never activated, which keep every feature), a member's punch card lives
// here under "card:<email>" instead of only on their phone. Punches come from paid Stripe orders
// made with the member's email, so they can't be faked, and the card follows them to a new phone.
// Rule, same as the app: one punch per order of at least rewards.punchValue (after discounts,
// shipping not counted), however big the order.
function cardsSyncedFor(cfg, plan) {
  if (!cfg?.rewards?.enabled || !cfg?.members?.enabled) return false;
  return !plan?.activatedAt || planState(plan).pro;
}
const CARD_SYNC_MS = 20e3, MIGRATE_MAX_CARDS = 3;
const cardSyncedAt = new Map(); // email -> last Stripe check, per Worker instance (saves KV writes)
async function getCard(env, email, cfg, local) {
  const card = await env.SHOP.get('card:' + email, 'json');
  if (card) return card;
  // First time: bring over the card already on this phone, so nobody loses punches with the update.
  // Capped, since a phone's own copy can't be checked.
  const P = cfg.rewards.punches || 10, l = local && typeof local === 'object' ? local : {};
  const earned = Math.max(0, Math.min(Math.floor(Number(l.earned) || 0), P * MIGRATE_MAX_CARDS));
  const claimed = Math.max(0, Math.min(Math.floor(Number(l.claimed) || 0), Math.floor(earned / P)));
  const ids = (Array.isArray(l.orders) ? l.orders : []).map(o => String(o?.key || o?.id || '')).filter(id => /^cs_/.test(id)).slice(0, 50);
  const next = { earned, claimed, orders: ids.map(id => ({ id, at: 0, spent: 0, punches: 0, fromPhone: true })), claims: [], created: Date.now() };
  await env.SHOP.put('card:' + email, JSON.stringify(next));
  return next;
}
// Adds a punch for any paid order by this member that isn't on the card yet.
async function syncCard(env, email, cfg, plan, card) {
  if (!env.STRIPE_SECRET_KEY || Date.now() - (cardSyncedAt.get(email) || 0) < CARD_SYNC_MS) return card;
  cardSyncedAt.set(email, Date.now());
  const account = plan?.activatedAt ? plan.account : '';
  if (plan?.activatedAt && !account) return card;
  const m = await env.SHOP.get('member:' + email, 'json');
  const since = Math.floor(Math.max(m?.since || 0, Date.now() - 365 * 864e5) / 1000) - 3600;
  const q = new URLSearchParams({ status: 'complete', limit: '50', 'customer_details[email]': email, 'created[gte]': String(since) });
  let sessions;
  try { sessions = (await stripe(env, '/checkout/sessions?' + q, { account })).data || [] } catch { return card }
  const have = new Set((card.orders || []).map(o => o.id)), value = Number(cfg.rewards.punchValue) || 20;
  const fresh = sessions.filter(s => s.payment_status === 'paid' && s.metadata?.fulfilment && s.metadata?.member === 'yes' && !have.has(s.id))
    .sort((a, b) => a.created - b.created)
    .map(s => { const spent = (s.amount_subtotal || 0) / 100; return { id: s.id, at: s.created * 1000, spent, punches: spent + 1e-9 >= value ? 1 : 0 } });
  if (!fresh.length) return card;
  const next = { ...card, earned: card.earned + fresh.reduce((a, o) => a + o.punches, 0), orders: [...fresh.reverse(), ...(card.orders || [])].slice(0, 60) };
  await env.SHOP.put('card:' + email, JSON.stringify(next));
  return next;
}
// What the phone and owner app see.
function cardView(card, cfg) {
  const P = cfg?.rewards?.punches || 10, onCard = Math.max(0, card.earned - card.claimed * P);
  return { earned: card.earned, claimed: card.claimed, onCard, full: onCard >= P, lastClaim: card.claims?.[0]?.at || 0,
    orders: (card.orders || []).filter(o => !o.fromPhone).slice(0, 8).map(({ id, at, spent, punches }) => ({ id, at, spent, punches })) };
}
function randomToken() { return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c])) }
async function sha256(text) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(x => x.toString(16).padStart(2, '0')).join('') }

// ---------- Pro: order list ----------
const ORDER_STATUS_KEY = 'order-status';
// A shop on the free plan gets a "this is a Pro feature" answer. Shops Mars never activated
// (no plan at all) keep every feature, as before.
async function proGate(env) {
  let plan = await getPlan(env);
  if (!plan?.activatedAt) return null;
  plan = await refreshPro(env, plan);
  return planState(plan).pro ? null : json({ error: 'This is a Pro feature. Upgrade to Pro to use it.', pro: false }, 402);
}
// Paid orders from the last 30 days, newest first, with each one's status.
async function listOrders(env) {
  if (!env.STRIPE_SECRET_KEY) return { error: 'Stripe is not connected yet', orders: [] };
  const plan = await getPlan(env), account = plan?.activatedAt ? plan.account : '';
  if (plan?.activatedAt && !account) return { orders: [], note: 'Orders show here once card payments are set up' };
  const since = Math.floor((Date.now() - 30 * 86400000) / 1000);
  const sessions = [];
  let after = '', pages = 0, livemode = null;
  while (pages < 3) {
    const q = new URLSearchParams({ status: 'complete', limit: '100', 'created[gte]': String(since) });
    q.append('expand[]', 'data.line_items');
    if (after) q.set('starting_after', after);
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions?' + q, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(account ? { 'Stripe-Account': account } : {}) } });
    const page = await res.json();
    if (!res.ok) return { error: page?.error?.message || 'Could not read orders from Stripe', orders: [] };
    for (const x of page.data) { livemode ??= x.livemode; if (x.metadata?.fulfilment && x.payment_status === 'paid') sessions.push(x) }
    pages++;
    if (!page.has_more || !page.data.length) break;
    after = page.data[page.data.length - 1].id;
  }
  const status = (await env.SHOP.get(ORDER_STATUS_KEY, 'json')) || {};
  const orders = sessions.map(x => {
    const c = x.customer_details || {};
    const shipTo = x.collected_information?.shipping_details || x.shipping_details || null;
    const a = shipTo?.address || null;
    return {
      id: x.id, ref: x.id.slice(-5).toUpperCase(), created: x.created * 1000,
      name: shipTo?.name || c.name || '', email: c.email || '', phone: c.phone || '',
      fulfilment: x.metadata.fulfilment === 'ship' ? 'ship' : 'pickup', member: x.metadata.member === 'yes',
      address: a ? [a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '',
      items: (x.line_items?.data || []).map(li => ({ name: String(li.description || 'Item'), qty: li.quantity || 1 })),
      total: (x.amount_total || 0) / 100, currency: x.currency || 'usd',
      status: status[x.id]?.status || 'new', statusAt: status[x.id]?.at || null,
    };
  });
  return { orders, testMode: livemode === false, truncated: pages >= 3 };
}

// ---------- Free tier and Pro subscription ----------
async function getPlan(env) { return (await env.SHOP.get('plan', 'json')) || null }
async function putPlan(env, plan) { await env.SHOP.put('plan', JSON.stringify({ ...plan, updated: Date.now() })) }
const numEnv = (v, fallback) => { const n = Number(v); return Number.isFinite(n) ? n : fallback };

// A shop with no plan record isn't managed by Mars at all. Otherwise it's on the free tier, or on
// Pro while plan.pro is true. There's no trial and no pause for non-payment: free is really free.
function planState(plan, now = Date.now()) {
  if (!plan?.activatedAt) return { state: 'none' };
  const pro = !!plan.pro;
  const endsAt = plan.proCurrentPeriodEnd || 0;
  const daysLeft = pro && endsAt ? Math.max(0, Math.ceil((endsAt - now) / DAY)) : null;
  const soon = pro && endsAt ? daysLeft <= PRO_RENEW_WARN_DAYS : false;
  return { state: pro ? 'pro' : 'free', pro, proCurrentPeriodEnd: endsAt || null, daysLeft, soon };
}
// If the owner finished Stripe's sign-up but Stripe approved it later, notice without waiting for the
// owner app: ask Stripe again, at most every 5 minutes, while card payments are still off.
async function refreshPayments(env, plan) {
  if (!plan?.activatedAt || !plan.account || plan.paymentsOn || Date.now() - (plan.checkedAt || 0) < PRO_RECHECK_MS) return plan;
  try {
    const a = await accountStatus(env, plan.account);
    const next = { ...plan, paymentsOn: !!a.charges_enabled, checkedAt: Date.now() };
    await putPlan(env, next);
    return next;
  } catch { return plan }
}
// Re-asks Stripe whether a Pro subscription is still active, so a cancellation (or a renewal
// failure) is picked up without needing a webhook. Checked at most every 5 minutes.
async function refreshPro(env, plan) {
  if (!plan?.proSubscriptionId || Date.now() - (plan.proCheckedAt || 0) < PRO_RECHECK_MS) return plan;
  try {
    const sub = await stripe(env, '/subscriptions/' + plan.proSubscriptionId);
    const active = sub.status === 'active' || sub.status === 'trialing';
    const next = { ...plan, pro: active, proCurrentPeriodEnd: sub.current_period_end ? sub.current_period_end * 1000 : plan.proCurrentPeriodEnd, proCheckedAt: Date.now() };
    await putPlan(env, next);
    return next;
  } catch { return plan }
}
function ordering(plan) {
  if (!plan?.activatedAt) return 'open';
  return plan.account && plan.paymentsOn ? 'open' : 'setup';
}
function planForOwner(plan, env) {
  const st = planState(plan);
  if (st.state === 'none') return st;
  return { ...st, proPrice: proPrice(env), termsAgreedAt: plan.termsAgreedAt || null,
    signup: plan.signup || {}, payments: { connected: !!plan.account, on: !!plan.paymentsOn }, ordering: ordering(plan) };
}
const proPrice = env => Number(env.PRO_PRICE) > 0 ? Number(env.PRO_PRICE) : DEFAULT_PRO_PRICE;
function signupFrom(b, prev = {}) {
  const pick = (k, max) => (typeof b?.[k] === 'string' ? clean(b[k], max) : prev?.[k] || '');
  return { name: pick('name', 60), business: pick('business', 80), email: pick('email', LIMITS.email).toLowerCase(), phone: pick('phone', LIMITS.phone) };
}
// Only send the owner back to a page on the shop's own site.
function sameSite(u, site) {
  try { const a = new URL(u), b = new URL(site); return a.origin === b.origin && a.protocol === 'https:' || a.origin === b.origin && a.hostname === 'localhost' ? a.origin + a.pathname : '' } catch { return '' }
}
// Stripe's Accounts v2 API (JSON body, dated version header). Used to create each shop's account.
const STRIPE_V2_VERSION = '2026-10-28.endive';
async function stripeV2(env, path, body = null) {
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Version': STRIPE_V2_VERSION };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch('https://api.stripe.com/v2' + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data?.error?.message || `error ${res.status}`); e.stripe = true; throw e }
  return data;
}
// Whether a shop's account can take cards. Reads it the v1 way (v2 accounts work there too); if
// Stripe ever refuses that, reads the v2 account and maps it to the same few fields.
async function accountStatus(env, id) {
  try { return await stripe(env, '/accounts/' + id) } catch (err) {
    const a = await stripeV2(env, '/core/accounts/' + id + '?include=configuration.merchant&include=requirements');
    const card = a.configuration?.merchant?.capabilities?.card_payments?.status;
    const payouts = a.configuration?.merchant?.capabilities?.stripe_balance?.payouts?.status;
    const due = (a.requirements?.entries || []).filter(e => e.minimum_deadline?.status !== 'eventually_due').map(e => e.description || 'details');
    return { charges_enabled: card === 'active', payouts_enabled: payouts === 'active', details_submitted: card === 'active' || card === 'pending', requirements: { currently_due: due, past_due: [], pending_verification: card === 'pending' ? ['pending'] : [] } };
  }
}
async function stripe(env, path, { form = null, account = '' } = {}) {
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (account) headers['Stripe-Account'] = account;
  const method = form ? 'POST' : (path.includes('?') ? 'GET' : 'GET');
  const res = await fetch('https://api.stripe.com/v1' + path, { method: form ? 'POST' : 'GET', headers, body: form || undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data?.error?.message || `error ${res.status}`); e.stripe = true; throw e }
  return data;
}
async function checkMars(request, env) {
  const real = env.MARS_PASSWORD || '';
  if (!real) return false;
  const ok = await sameText(request.headers.get('X-Mars-Password') || '', real);
  if (!ok) await new Promise(r => setTimeout(r, 1000));
  return ok;
}

// ---------- Helpers ----------
let cached = null, cachedAt = 0;
const tenantCache = new Map(); // slug -> { cfg, at }
async function loadConfig(env) {
  // Self-serve shops (multi-shop Worker) keep their catalog in KV, edited from the owner app.
  if (env.TENANT) {
    const hit = tenantCache.get(env.TENANT);
    if (hit && Date.now() - hit.at < 10_000) return hit.cfg;
    const cfg = (await env.SHOP.get('config', 'json')) || starterConfig('Your shop', '');
    tenantCache.set(env.TENANT, { cfg, at: Date.now() });
    return cfg;
  }
  if (cached && Date.now() - cachedAt < 60_000) return cached;
  if (!env.SITE_URL) throw new Error('SITE_URL is not set');
  const res = await fetch(env.SITE_URL, { cf: { cacheTtl: 60 } });
  if (!res.ok) throw new Error(`Could not load the shop page (${res.status})`);
  const html = await res.text();
  const m = html.match(/<script[^>]*id=["']shop-config["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) throw new Error('shop-config block not found on the shop page');
  const cfg = JSON.parse(m[1]);
  if (!Array.isArray(cfg.products)) throw new Error('shop-config has no products');
  cached = cfg; cachedAt = Date.now();
  return cfg;
}
// A new self-serve shop's starting catalog: their name, no products yet.
function starterConfig(name, email) {
  const initials = String(name).split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || 'S';
  return {
    store: { name, tagline: '', initials, logo: '', brandColor: '#072448', colors: { brand: '#072448', accent: '#ff6150', member: '#4ed4d2', reward: '#ffcb00', highlight: '#f8a94b' }, address: '', hours: '', phone: '', email: email || '', shareUrl: '' },
    privacy: { page: 'privacy.html', effective: new Date().toISOString().slice(0, 10), host: 'Cloudflare', reviewed: false },
    api: '',
    shipping: { enabled: false, flat: 0 },
    rewards: { enabled: true, punchValue: 20, punches: 10, reward: 'a free item' },
    members: { enabled: true, percentOff: 10, perks: ['Member prices on everything', 'Members-only drops', 'A rewards punch on every order of $20 or more'] },
    categories: [],
    products: [],
  };
}
const HEX = /^#[0-9a-fA-F]{6}$/;
function cleanCatalog(b, cur) {
  const t = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const s = b.store || {}, curS = cur.store || {};
  const name = t(s.name, 60) || curS.name;
  if (!name) return { error: 'Your shop needs a name' };
  const brand = HEX.test(s.brandColor) ? s.brandColor : curS.brandColor || '#072448';
  const accent = HEX.test(s.accent) ? s.accent : curS.colors?.accent || '#ff6150';
  const store = { ...curS, name, tagline: t(s.tagline, 80), address: t(s.address, 120), hours: t(s.hours, 120), phone: t(s.phone, 30), email: t(s.email, 120),
    initials: name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join(''), brandColor: brand, colors: { ...(curS.colors || {}), brand, accent } };
  const list = Array.isArray(b.products) ? b.products : cur.products;
  if (list.length > 100) return { error: 'Up to 100 products' };
  const ids = new Set(), products = [];
  for (const p of list) {
    const pname = t(p.name, 60); if (!pname) return { error: 'Every product needs a name' };
    const price = Math.round(Number(p.price) * 100) / 100;
    if (!(price >= 0.5 && price <= 10000)) return { error: `Check the price for ${pname} (between $0.50 and $10,000)` };
    let id = typeof p.id === 'string' && /^[a-z0-9-]{1,40}$/.test(p.id) ? p.id : '';
    if (!id || ids.has(id)) id = (pname.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'item') + '-' + Math.random().toString(36).slice(2, 6);
    ids.add(id);
    const sizes = (Array.isArray(p.sizes) ? p.sizes : String(p.sizes || '').split(',')).map(x => t(String(x), 12)).filter(Boolean).slice(0, 12);
    products.push({ id, name: pname, category: t(p.category, 30) || 'Products', price, sizes: sizes.length ? sizes : ['One size'], desc: t(p.desc, 300), color: HEX.test(p.color) ? p.color : brand });
  }
  const categories = [...new Set(products.map(p => p.category))];
  const sh = b.shipping || cur.shipping || {};
  const flat = Math.round(Number(sh.flat) * 100) / 100;
  const shipping = { enabled: !!sh.enabled && flat >= 0 && flat <= 100, flat: flat >= 0 && flat <= 100 ? flat : 0 };
  return { ...cur, store, products, categories, shipping };
}
async function getSettings(env) {
  return (await env.SHOP.get('settings', 'json')) || { drop: null, sales: {}, memberPercent: null, photos: {}, updated: 0 };
}
const round2 = n => Math.round(n * 100) / 100;
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// The owner signs in with their own password once they've chosen one. Until then, ADMIN_PASSWORD
// works as a one-time setup code: it signs them in only so they can pick their own password, and
// stops working the moment they do. Mars can reset it from mars.html (the setup code works again).
async function checkPassword(request, env) { return (await passwordCheck(request, env)).ok }
async function passwordCheck(request, env) {
  const given = request.headers.get('X-Admin-Password') || '';
  const stored = await env.SHOP.get(OWNER_PASS_KEY, 'json');
  let ok = false;
  if (stored?.hash) ok = given.length > 0 && await sameText(await hashPassword(given, stored.salt, stored.iter), stored.hash);
  else if (env.ADMIN_PASSWORD) ok = await sameText(given, env.ADMIN_PASSWORD);
  if (!ok) await new Promise(r => setTimeout(r, 1000)); // slows down password guessing
  return { ok, setupCode: ok && !stored?.hash };
}
const OWNER_PASS_KEY = 'owner-password';
const PASS_ITER = 20000; // kept modest so each sign-in stays inside the free plan's CPU allowance
async function hashPassword(password, saltB64, iter = PASS_ITER) {
  const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}
async function saveOwnerPassword(env, password) {
  const salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  await env.SHOP.put(OWNER_PASS_KEY, JSON.stringify({ salt, iter: PASS_ITER, hash: await hashPassword(password, salt), setAt: Date.now() }));
}
async function sameText(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password, X-Mars-Password',
    'Access-Control-Max-Age': '86400',
  };
}
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...cors(), 'Content-Type': 'application/json', ...extra } });
}
function denied() { return json({ error: 'Wrong password' }, 401); }
