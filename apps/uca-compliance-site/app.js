import { PRODUCT_DESCRIPTIONS } from './product-descriptions.js?v=1';

const LIVE_CATALOG_API = 'https://mac.faizal.uk/api/products/public/catalog';

let catalog = [];
let activeCategory = 'All';
let searchQuery = '';
let activeView = 'home'; // 'home' | 'products' | 'product' | 'about'
let selectedProduct = null;
let selectedBatch = null;

function buildDescription(product) {
  const key = String(product.name || '').trim().toUpperCase();
  if (PRODUCT_DESCRIPTIONS[key]) {
    return PRODUCT_DESCRIPTIONS[key];
  }
  if (product.description && String(product.description).trim()) {
    return product.description.trim();
  }
  const cat = (product.category_name || 'Ayurvedic Formulation').split('/')[0].trim();
  const pack =
    product.pack ||
    (product.variants?.[0]?.pack_size_value
      ? `${product.variants[0].pack_size_value} ${product.variants[0].pack_size_type}`
      : 'Standard Pack');
  const hsn = product.hsn_code ? ` (HSN ${product.hsn_code})` : '';
  return `Authentic GMP-certified ${cat} formulation manufactured by Utkal Chemical Aushadhalaya (Estd. 1952). Supplied in ${pack} commercial packaging${hsn} for licensed pharmacies and distributors.`;
}

function formatINR(val) {
  const num = Number(val || 0);
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function animateNumbers(container) {
  if (!container) return;
  container.querySelectorAll('[data-rollover]').forEach((el) => {
    const target = Number(el.getAttribute('data-rollover') || 0);
    const kind = el.getAttribute('data-rollover-kind') || 'int';
    const prefix = el.getAttribute('data-prefix') || '';
    const suffix = el.getAttribute('data-suffix') || '';
    const startVal = Number(el.getAttribute('data-start') || 0);
    const duration = 550;
    const t0 = performance.now();

    const tick = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const cur = startVal + (target - startVal) * easeOutCubic(p);
      if (kind === 'inr') {
        el.textContent = prefix + formatINR(cur) + suffix;
      } else {
        el.textContent = prefix + Math.round(cur).toLocaleString('en-IN') + suffix;
      }
      if (p < 1) requestAnimationFrame(tick);
      else {
        el.textContent =
          kind === 'inr'
            ? prefix + formatINR(target) + suffix
            : prefix + Math.round(target).toLocaleString('en-IN') + suffix;
      }
    };
    requestAnimationFrame(tick);
  });
}

function formatDate(val) {
  if (!val) return 'Verified Active';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function initTheme() {
  const saved = localStorage.getItem('utkal_theme') || 'system';
  const apply = (mode) => {
    const isDark =
      mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', isDark);
    const btn = document.getElementById('themeToggleBtn');
    if (btn) {
      const icon =
        mode === 'dark'
          ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'
          : mode === 'light'
            ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>'
            : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>';
      const label = mode.charAt(0).toUpperCase() + mode.slice(1);
      btn.innerHTML = `${icon}<span>${label}</span>`;
    }
  };
  apply(saved);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if ((localStorage.getItem('utkal_theme') || 'system') === 'system') apply('system');
  });
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const order = ['system', 'light', 'dark'];
    const cur = localStorage.getItem('utkal_theme') || 'system';
    const next = order[(order.indexOf(cur) + 1) % order.length];
    localStorage.setItem('utkal_theme', next);
    apply(next);
  });
}

function parseRoute() {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const pMatch = path.match(/^\/(?:public\/)?product\/([^/]+)/i);
  const bMatch = path.match(/^\/(?:public\/)?batch\/([^/]+)/i);
  const sku = pMatch?.[1] || params.get('product') || params.get('sku');
  const batchId = bMatch?.[1] || params.get('batch');

  if (path.toLowerCase().startsWith('/products')) {
    activeView = 'products';
    return;
  }

  if (sku) {
    const found = catalog.find(
      (p) => String(p.id) === sku || p.name.toLowerCase() === decodeURIComponent(sku).toLowerCase()
    );
    if (found) {
      selectedProduct = found;
      selectedBatch = found.variants?.[0]?.batches?.[0] || null;
      activeView = 'product';
      return;
    }
  }
  if (batchId) {
    for (const p of catalog) {
      for (const v of p.variants || []) {
        const b = (v.batches || []).find(
          (bt) =>
            String(bt.id) === batchId ||
            String(bt.batch_no).toLowerCase() === decodeURIComponent(batchId).toLowerCase()
        );
        if (b) {
          selectedProduct = p;
          selectedBatch = b;
          activeView = 'product';
          return;
        }
      }
    }
  }
}

function productCardHtml(p) {
  const cat = (p.category_name || 'General').split('/')[0].trim();
  const desc = buildDescription(p);
  const mrp = p.mrp ?? p.variants?.[0]?.batches?.[0]?.mrp ?? 0;
  const pack =
    p.pack ||
    (p.variants?.[0] ? `${p.variants[0].pack_size_value} ${p.variants[0].pack_size_type}` : 'Standard');
  return `
    <article class="tile" data-product-id="${p.id}" style="cursor:pointer; display:flex; flex-direction:column; justify-content:space-between; gap:12px;">
      <div>
        <div style="display:flex; justify-content:space-between; gap:8px; align-items:flex-start;">
          <div>
            <div style="font-size:0.7rem; color:var(--muted); font-weight:500;">${cat}</div>
            <h3 style="margin:2px 0 0; font-size:0.95rem; font-weight:600;">${p.name}</h3>
          </div>
          <span class="tabular-nums" style="font-weight:600; font-size:0.95rem;" data-rollover="${Number(mrp)}" data-rollover-kind="inr">${formatINR(mrp)}</span>
        </div>
        <p style="margin:8px 0 0; font-size:0.78rem; color:var(--muted); display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden;">
          ${desc}
        </p>
      </div>
      <div style="display:flex; justify-content:space-between; align-items:center; padding-top:10px; border-top:1px solid var(--border); font-size:0.74rem; color:var(--muted);">
        <span>Pack: <strong style="color:var(--text);">${pack}</strong></span>
        <span style="color:var(--indigo); font-weight:500;">Verify &amp; Details →</span>
      </div>
    </article>
  `;
}

function attachProductCardHandlers(root) {
  root.querySelectorAll('[data-product-id]').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.getAttribute('data-product-id');
      const found = catalog.find((p) => String(p.id) === id);
      if (found) {
        selectedProduct = found;
        selectedBatch = found.variants?.[0]?.batches?.[0] || null;
        activeView = 'product';
        window.scrollTo({ top: 0, behavior: 'smooth' });
        render();
      }
    });
  });
}

function renderHome() {
  const root = document.getElementById('mainView');
  if (!root) return;

  const featured = catalog.slice(0, 6);

  root.innerHTML = `
    <div class="page-in" style="display:flex; flex-direction:column; gap:22px;">
      <!-- Brand Hero -->
      <section class="squircle" style="padding:32px 28px;">
        <span class="badge">🏅 Odisha's 2nd Oldest AYUSH Company · Est. 1952 · GMP Certified</span>
        <h1 style="margin:14px 0 10px; font-size:clamp(1.65rem, 3vw, 2.35rem); letter-spacing:-0.025em; line-height:1.18;">
          Classical Ayurvedic &amp; Healthcare Formulations Since 1952
        </h1>
        <p style="margin:0; font-size:0.95rem; color:var(--muted); max-width:700px;">
          Founded by Late Kaviraj Krishna Chandra Tripathy Sharma, Utkal Chemical Aushadhalaya manufactures
          authentic Asava-Arishta, Ghrita, Modak, Rasa, and herbal medicines for licensed pharmacies and distributors across India.
        </p>
        <div style="display:flex; flex-wrap:wrap; gap:10px; margin-top:22px;">
          <button type="button" class="btn btn-primary" id="heroExploreBtn">Explore All ${catalog.length} Products →</button>
          <button type="button" class="btn" id="heroAboutBtn">Offices &amp; Licensing</button>
        </div>

        <!-- 4 Rounded Highlight Tiles -->
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px; margin-top:26px;">
          <div class="tile">
            <div style="font-size:0.72rem; color:var(--muted);">Heritage</div>
            <div class="tabular-nums" style="font-size:1.35rem; font-weight:700; margin-top:4px;" data-rollover="1952" data-start="1900" data-prefix="Est. ">Est. 1952</div>
            <div style="font-size:0.74rem; color:var(--muted); margin-top:2px;">70+ years in Odisha</div>
          </div>
          <div class="tile">
            <div style="font-size:0.72rem; color:var(--muted);">Formulations</div>
            <div class="tabular-nums" style="font-size:1.35rem; font-weight:700; margin-top:4px;" data-rollover="${catalog.length}" data-suffix="+ SKUs">${catalog.length}+ SKUs</div>
            <div style="font-size:0.74rem; color:var(--muted); margin-top:2px;">Classical AYUSH range</div>
          </div>
          <div class="tile">
            <div style="font-size:0.72rem; color:var(--muted);">Quality Standard</div>
            <div style="font-size:1.35rem; font-weight:700; margin-top:4px;">GMP Certified</div>
            <div style="font-size:0.74rem; color:var(--muted); margin-top:2px;">QR-verified batches</div>
          </div>
          <div class="tile">
            <div style="font-size:0.72rem; color:var(--muted);">Direct Supply</div>
            <div class="tabular-nums" style="font-size:1.35rem; font-weight:700; margin-top:4px;" data-rollover="2" data-suffix=" Offices">2 Offices</div>
            <div style="font-size:0.74rem; color:var(--muted); margin-top:2px;">Aska &amp; Bhubaneswar</div>
          </div>
        </div>
      </section>

      <!-- Featured Formulations Preview -->
      <section class="squircle">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px;">
          <div>
            <h2 style="margin:0; font-size:1.15rem;">Featured Formulations</h2>
            <p style="margin:2px 0 0; font-size:0.8rem; color:var(--muted);">Selected classical preparations with INR MRP &amp; batch verification</p>
          </div>
          <button type="button" class="btn" id="viewAllProductsBtn">View Full Catalog (${catalog.length}) →</button>
        </div>
        <div class="catalog-grid">
          ${featured.map(productCardHtml).join('')}
        </div>
      </section>

      <!-- Registered Offices & Contact -->
      <section class="squircle">
        <h2 style="margin:0 0 12px; font-size:1.05rem;">Registered Offices &amp; Customer Support</h2>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(230px, 1fr)); gap:14px;">
          <div class="tile">
            <div style="font-weight:600; font-size:0.84rem;">Office &amp; Factory</div>
            <div style="font-size:0.8rem; color:var(--muted); margin-top:4px;">Binoba Marg, Aska – 761110, Dist. Ganjam, Odisha, India</div>
          </div>
          <div class="tile">
            <div style="font-weight:600; font-size:0.84rem;">City Office</div>
            <div style="font-size:0.8rem; color:var(--muted); margin-top:4px;">Basera Complex, Dumduma, Bhubaneswar – 751019, Dist. Khurda, Odisha</div>
          </div>
          <div class="tile">
            <div style="font-weight:600; font-size:0.84rem;">Phone &amp; Email</div>
            <div style="font-size:0.8rem; color:var(--muted); margin-top:4px;">8480476598<br/>utkalchemicalasuhadhalaya@gmail.com</div>
          </div>
        </div>
      </section>
    </div>
  `;

  document.getElementById('heroExploreBtn')?.addEventListener('click', () => {
    activeView = 'products';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    render();
  });
  document.getElementById('viewAllProductsBtn')?.addEventListener('click', () => {
    activeView = 'products';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    render();
  });
  document.getElementById('heroAboutBtn')?.addEventListener('click', () => {
    activeView = 'about';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    render();
  });

  attachProductCardHandlers(root);
  animateNumbers(root);
}

function renderProductsPage() {
  const root = document.getElementById('mainView');
  if (!root) return;

  const categories = ['All', ...new Set(catalog.map((p) => (p.category_name || 'General').split('/')[0].trim()))];
  const q = searchQuery.trim().toLowerCase();

  const filtered = catalog.filter((p) => {
    const cat = (p.category_name || 'General').split('/')[0].trim();
    const catOk = activeCategory === 'All' || cat === activeCategory;
    const textOk =
      !q ||
      p.name.toLowerCase().includes(q) ||
      (p.odia_name && p.odia_name.toLowerCase().includes(q)) ||
      cat.toLowerCase().includes(q) ||
      String(p.hsn_code || '').includes(q);
    return catOk && textOk;
  });

  root.innerHTML = `
    <div class="page-in" style="display:flex; flex-direction:column; gap:20px;">
      <section class="squircle">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; gap:16px; align-items:center;">
          <div>
            <span class="badge">Product Catalog &amp; Batch Verification</span>
            <h1 style="margin:10px 0 4px; font-size:1.55rem; letter-spacing:-0.02em;">All Formulations (<span class="tabular-nums" data-rollover="${filtered.length}">${filtered.length}</span>)</h1>
            <p style="margin:0; font-size:0.84rem; color:var(--muted);">
              Click any product to inspect pack sizes, INR pricing, HSN code, and batch verification.
            </p>
          </div>
          <button type="button" class="btn" id="productsBackHomeBtn">← Home</button>
        </div>

        <div class="pills">
          ${categories
            .map(
              (c) =>
                `<button class="pill ${c === activeCategory ? 'active' : ''}" data-cat="${c.replace(/"/g, '&quot;')}">${c}</button>`
            )
            .join('')}
        </div>
      </section>

      <section class="catalog-grid content-in">
        ${filtered.map(productCardHtml).join('')}
      </section>
    </div>
  `;

  document.getElementById('productsBackHomeBtn')?.addEventListener('click', () => {
    activeView = 'home';
    render();
  });

  root.querySelectorAll('[data-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeCategory = btn.getAttribute('data-cat') || 'All';
      renderProductsPage();
    });
  });

  attachProductCardHandlers(root);
  animateNumbers(root);
}

function renderProductDetail() {
  const root = document.getElementById('mainView');
  if (!root || !selectedProduct) return;

  const p = selectedProduct;
  const cat = (p.category_name || 'Ayurvedic Formulation').trim();
  const desc = buildDescription(p);
  const variants = p.variants || [];
  const batch = selectedBatch || variants?.[0]?.batches?.[0] || null;

  root.innerHTML = `
    <div class="page-in" style="display:flex; flex-direction:column; gap:18px;">
      <div style="display:flex; gap:10px;">
        <button class="btn" id="backToProductsBtn">← All Products</button>
        <button class="btn" id="detailHomeBtn">Home</button>
      </div>

      <section class="squircle">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; gap:16px; align-items:flex-start;">
          <div>
            <span class="badge">✓ Verified Genuine Product · GMP Certified</span>
            <h1 style="margin:10px 0 4px; font-size:1.75rem;">${p.name}</h1>
            ${p.odia_name ? `<div style="font-size:0.9rem; color:var(--muted);">${p.odia_name}</div>` : ''}
            <div style="margin-top:6px; font-size:0.82rem; color:var(--muted);">
              Category: <strong style="color:var(--text);">${cat}</strong>
              ${p.hsn_code ? ` · HSN Code: <strong style="color:var(--text);">${p.hsn_code}</strong>` : ''}
            </div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:0.75rem; color:var(--muted);">Standard MRP (INR)</div>
            <div class="tabular-nums" style="font-size:1.75rem; font-weight:700;" data-rollover="${Number(p.mrp ?? batch?.mrp ?? 0)}" data-rollover-kind="inr">${formatINR(p.mrp ?? batch?.mrp ?? 0)}</div>
          </div>
        </div>

        <div class="tile" style="margin-top:18px;">
          <div style="font-size:0.75rem; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">Product Description &amp; Usage</div>
          <p style="margin:6px 0 0; font-size:0.9rem;">${desc}</p>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:14px; margin-top:16px;">
          <div class="tile">
            <div style="font-size:0.78rem; font-weight:600; margin-bottom:10px;">Available Pack Sizes &amp; Pricing</div>
            ${
              variants.length
                ? variants
                    .map((v) => {
                      const vMrp = v.batches?.[0]?.mrp ?? p.mrp ?? 0;
                      return `<div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid var(--border); font-size:0.84rem;">
                        <span>${v.pack_size_value} ${v.pack_size_type}</span>
                        <strong class="tabular-nums">${formatINR(vMrp)}</strong>
                      </div>`;
                    })
                    .join('')
                : `<div style="font-size:0.84rem;">${p.pack || 'Standard Pack'} — <strong>${formatINR(p.mrp || 0)}</strong></div>`
            }
          </div>

          <div class="tile">
            <div style="font-size:0.78rem; font-weight:600; margin-bottom:10px;">Batch &amp; Manufacturing Verification</div>
            ${
              batch
                ? `
                  <div style="font-size:0.84rem; display:flex; flex-direction:column; gap:6px;">
                    <div style="display:flex; justify-content:space-between;"><span style="color:var(--muted);">Batch No</span><strong>${batch.batch_no || 'Verified'}</strong></div>
                    <div style="display:flex; justify-content:space-between;"><span style="color:var(--muted);">Mfg Date</span><span>${formatDate(batch.mfg_date)}</span></div>
                    <div style="display:flex; justify-content:space-between;"><span style="color:var(--muted);">Exp Date</span><span>${batch.exp_date ? formatDate(batch.exp_date) : 'As printed on label'}</span></div>
                    <div style="display:flex; justify-content:space-between;"><span style="color:var(--muted);">Status</span><span style="color:var(--accent); font-weight:600;">Authentic Batch</span></div>
                  </div>
                `
                : `<div style="font-size:0.82rem; color:var(--muted);">Manufactured at Binoba Marg, Aska – 761110, Odisha.</div>`
            }
          </div>
        </div>
      </section>
    </div>
  `;

  document.getElementById('backToProductsBtn')?.addEventListener('click', () => {
    activeView = 'products';
    render();
  });
  document.getElementById('detailHomeBtn')?.addEventListener('click', () => {
    activeView = 'home';
    render();
  });
  animateNumbers(root);
}

function renderAbout() {
  const root = document.getElementById('mainView');
  if (!root) return;
  root.innerHTML = `
    <section class="squircle page-in">
      <span class="badge">Established 1952 · Odisha, India</span>
      <h1 style="margin:10px 0 6px; font-size:1.65rem;">About Utkal Chemical Aushadhalaya</h1>
      <p style="font-size:0.9rem; color:var(--muted); max-width:740px;">
        Founded by Late Kaviraj Krishna Chandra Tripathy Sharma in 1952, Utkal Chemical Aushadhalaya is Odisha's 2nd oldest AYUSH-registered manufacturer of classical Ayurvedic medicines, Asava-Arishta, Ghrita, Modak, Rasa, and healthcare formulations.
      </p>
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:14px; margin-top:20px;">
        <div class="tile">
          <div style="font-weight:600; font-size:0.85rem;">Office &amp; Factory</div>
          <div style="font-size:0.82rem; color:var(--muted); margin-top:4px;">Binoba Marg, Aska – 761110, Dist. Ganjam, Odisha, India</div>
        </div>
        <div class="tile">
          <div style="font-weight:600; font-size:0.85rem;">City Office</div>
          <div style="font-size:0.82rem; color:var(--muted); margin-top:4px;">Basera Complex, Dumduma, Bhubaneswar – 751019, Dist. Khurda, Odisha, India</div>
        </div>
        <div class="tile">
          <div style="font-weight:600; font-size:0.85rem;">Contact &amp; Support</div>
          <div style="font-size:0.82rem; color:var(--muted); margin-top:4px;">Phone: 8480476598<br/>Email: utkalchemicalasuhadhalaya@gmail.com</div>
        </div>
      </div>
    </section>
  `;
}

function renderSearchDropdown(open) {
  const dd = document.getElementById('searchDropdown');
  if (!dd) return;
  if (!open) {
    dd.classList.remove('open');
    return;
  }

  const q = searchQuery.trim().toLowerCase();
  const matches = (
    q
      ? catalog.filter((p) => {
          const cat = (p.category_name || '').toLowerCase();
          return (
            p.name.toLowerCase().includes(q) ||
            (p.odia_name && p.odia_name.toLowerCase().includes(q)) ||
            cat.includes(q) ||
            String(p.hsn_code || '').includes(q)
          );
        })
      : catalog
  ).slice(0, 10);

  const headerLabel = q ? `Matching Products (${matches.length})` : 'Popular Formulations';

  dd.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; padding:4px 8px 8px; font-size:0.7rem; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em;">
      <span>${headerLabel}</span>
      <button type="button" id="ddViewAllBtn" style="border:none; background:none; color:var(--indigo); font-size:0.72rem; font-weight:600; cursor:pointer;">View All →</button>
    </div>
    ${
      matches.length === 0
        ? `<div style="padding:16px 8px; text-align:center; font-size:0.8rem; color:var(--muted);">No products matching "${searchQuery}"</div>`
        : matches
            .map((p) => {
              const cat = (p.category_name || 'Ayurvedic').split('/')[0].trim();
              const mrp = p.mrp ?? p.variants?.[0]?.batches?.[0]?.mrp ?? 0;
              const pack = p.pack || (p.variants?.[0] ? `${p.variants[0].pack_size_value} ${p.variants[0].pack_size_type}` : '');
              return `
                <div class="search-item" data-dd-id="${p.id}">
                  <div style="min-width:0;">
                    <div style="font-size:0.84rem; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${p.name}</div>
                    <div style="font-size:0.72rem; color:var(--muted);">${cat}${pack ? ` · ${pack}` : ''}</div>
                  </div>
                  <span class="tabular-nums" style="font-size:0.82rem; font-weight:600; shrink:0;">${formatINR(mrp)}</span>
                </div>
              `;
            })
            .join('')
    }
  `;

  dd.classList.add('open');

  document.getElementById('ddViewAllBtn')?.addEventListener('click', () => {
    dd.classList.remove('open');
    activeView = 'products';
    render();
  });

  dd.querySelectorAll('[data-dd-id]').forEach((row) => {
    row.addEventListener('click', () => {
      const id = row.getAttribute('data-dd-id');
      const found = catalog.find((p) => String(p.id) === id);
      if (found) {
        selectedProduct = found;
        selectedBatch = found.variants?.[0]?.batches?.[0] || null;
        activeView = 'product';
        dd.classList.remove('open');
        window.scrollTo({ top: 0, behavior: 'smooth' });
        render();
      }
    });
  });
}

function positionDockIndicator(draggingLeft = null) {
  const group = document.getElementById('dockGroup');
  const indicator = document.getElementById('dockIndicator');
  const activeBtn = group?.querySelector('[data-nav].active');
  if (!group || !indicator || !activeBtn) return;
  const gRect = group.getBoundingClientRect();
  const aRect = activeBtn.getBoundingClientRect();
  const left = draggingLeft !== null ? draggingLeft : aRect.left - gRect.left;
  indicator.style.width = `${aRect.width}px`;
  indicator.style.transform = `translate3d(${left - 2}px, 0, 0)`;
  indicator.style.transition =
    draggingLeft !== null
      ? 'none'
      : 'transform 340ms cubic-bezier(0.22, 1, 0.36, 1), width 260ms cubic-bezier(0.22, 1, 0.36, 1)';
}

function initDraggableDock() {
  const group = document.getElementById('dockGroup');
  const indicator = document.getElementById('dockIndicator');
  if (!group || !indicator) return;

  let dragState = null;

  group.addEventListener('pointerdown', (e) => {
    const activeBtn = group.querySelector('[data-nav].active');
    if (!activeBtn) return;
    const gRect = group.getBoundingClientRect();
    const aRect = activeBtn.getBoundingClientRect();
    dragState = {
      startX: e.clientX,
      initLeft: aRect.left - gRect.left,
      width: aRect.width,
      moved: false,
      curLeft: aRect.left - gRect.left,
    };
  });

  group.addEventListener('pointermove', (e) => {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    if (!dragState.moved && Math.abs(dx) > 6) {
      dragState.moved = true;
      group.setPointerCapture(e.pointerId);
    }
    if (!dragState.moved) return;
    const maxLeft = Math.max(2, group.clientWidth - dragState.width - 2);
    dragState.curLeft = Math.max(2, Math.min(maxLeft, dragState.initLeft + dx));
    positionDockIndicator(dragState.curLeft);
  });

  const finish = (e) => {
    if (!dragState) return;
    if (group.hasPointerCapture(e.pointerId)) group.releasePointerCapture(e.pointerId);
    if (dragState.moved) {
      const center = dragState.curLeft + dragState.width / 2;
      const gRect = group.getBoundingClientRect();
      let best = activeView;
      let bestDist = Infinity;
      group.querySelectorAll('[data-nav]').forEach((btn) => {
        const r = btn.getBoundingClientRect();
        const c = r.left - gRect.left + r.width / 2;
        const dist = Math.abs(center - c);
        if (dist < bestDist) {
          bestDist = dist;
          best = btn.getAttribute('data-nav') || best;
        }
      });
      if (best !== activeView) {
        activeView = best;
        window.scrollTo({ top: 0, behavior: 'smooth' });
        render();
      } else {
        positionDockIndicator(null);
      }
    }
    dragState = null;
  };

  group.addEventListener('pointerup', finish);
  group.addEventListener('pointercancel', finish);
  window.addEventListener('resize', () => positionDockIndicator(null));
}

function render() {
  document.querySelectorAll('[data-nav]').forEach((b) => {
    const target = b.getAttribute('data-nav');
    b.classList.toggle(
      'active',
      target === activeView || (activeView === 'product' && target === 'products')
    );
  });
  if (activeView === 'product') renderProductDetail();
  else if (activeView === 'products') renderProductsPage();
  else if (activeView === 'about') renderAbout();
  else renderHome();
  requestAnimationFrame(() => positionDockIndicator(null));
}

async function boot() {
  initTheme();
  initDraggableDock();

  try {
    const fb = await fetch('/catalog-fallback.json');
    if (fb.ok) catalog = await fb.json();
  } catch {}

  parseRoute();
  render();

  try {
    const live = await fetch(LIVE_CATALOG_API);
    if (live.ok) {
      const data = await live.json();
      if (Array.isArray(data) && data.length > 0) {
        catalog = data;
        parseRoute();
        render();
      }
    }
  } catch {}

  const searchInput = document.getElementById('catalogSearchInput');
  const searchContainer = document.getElementById('searchContainer');

  searchInput?.addEventListener('focus', () => renderSearchDropdown(true));
  searchInput?.addEventListener('input', (e) => {
    searchQuery = e.target.value || '';
    renderSearchDropdown(true);
    if (activeView === 'products') renderProductsPage();
  });

  document.addEventListener('click', (e) => {
    if (searchContainer && !searchContainer.contains(e.target)) {
      renderSearchDropdown(false);
    }
  });

  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput?.focus();
      renderSearchDropdown(true);
    } else if (e.key === 'Escape') {
      renderSearchDropdown(false);
    }
  });

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeView = btn.getAttribute('data-nav') || 'home';
      window.scrollTo({ top: 0, behavior: 'smooth' });
      render();
    });
  });

  document.getElementById('brandHomeBtn')?.addEventListener('click', () => {
    activeView = 'home';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    render();
  });
}

boot();
