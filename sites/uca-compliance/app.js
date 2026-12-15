const LIVE_CATALOG_API = 'https://mac.faizal.uk/api/products/public/catalog';

let catalog = [];
let activeCategory = 'All';
let searchQuery = '';
let activeView = 'catalog'; // 'catalog' | 'product' | 'about'
let selectedProduct = null;
let selectedBatch = null;

function buildDescription(product) {
  if (product.description && String(product.description).trim()) {
    return product.description.trim();
  }
  const cat = (product.category_name || 'Ayurvedic Formulation').split('/')[0].trim();
  const pack = product.pack || product.variants?.[0]?.pack_size_value
    ? `${product.pack || `${product.variants[0].pack_size_value} ${product.variants[0].pack_size_type}`}`
    : 'Standard Pack';
  const hsn = product.hsn_code ? ` (HSN ${product.hsn_code})` : '';
  return `Authentic GMP-certified ${cat} formulation manufactured by Utkal Chemical Aushadhalaya (Estd. 1952). Supplied in ${pack} commercial packaging${hsn} for licensed pharmacies and distributors.`;
}

function formatINR(val) {
  const num = Number(val || 0);
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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
    if (btn) btn.textContent = mode === 'dark' ? '🌙 Dark' : mode === 'light' ? '☀️ Light' : '🖥️ System';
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
          (bt) => String(bt.id) === batchId || String(bt.batch_no).toLowerCase() === decodeURIComponent(batchId).toLowerCase()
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

function renderCatalog() {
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
    <div class="fade-in" style="display:flex; flex-direction:column; gap:20px;">
      <section class="squircle">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; gap:16px; align-items:center;">
          <div>
            <span class="badge">🏅 GMP Certified · Odisha's 2nd Oldest AYUSH Company (Est. 1952)</span>
            <h1 style="margin:10px 0 4px; font-size:1.65rem; letter-spacing:-0.02em;">Ayurvedic &amp; Healthcare Product Catalog</h1>
            <p style="margin:0; font-size:0.875rem; color:var(--muted); max-width:660px;">
              Browse all ${catalog.length} authentic formulations with verified pack sizes, INR pricing, HSN codes, and QR batch verification.
            </p>
          </div>
          <div style="font-size:0.8rem; color:var(--muted); text-align:right;">
            <div><strong>Showing ${filtered.length}</strong> of ${catalog.length} products</div>
            <div>Click any product to verify batch &amp; details</div>
          </div>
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

      <section class="catalog-grid">
        ${filtered
          .map((p) => {
            const cat = (p.category_name || 'General').split('/')[0].trim();
            const desc = buildDescription(p);
            const mrp = p.mrp ?? p.variants?.[0]?.batches?.[0]?.mrp ?? 0;
            const pack = p.pack || (p.variants?.[0] ? `${p.variants[0].pack_size_value} ${p.variants[0].pack_size_type}` : 'Standard');
            return `
              <article class="tile" data-product-id="${p.id}" style="cursor:pointer; display:flex; flex-direction:column; justify-content:space-between; gap:12px;">
                <div>
                  <div style="display:flex; justify-content:space-between; gap:8px; align-items:flex-start;">
                    <div>
                      <div style="font-size:0.7rem; color:var(--muted); font-weight:500;">${cat}</div>
                      <h3 style="margin:2px 0 0; font-size:0.95rem; font-weight:600;">${p.name}</h3>
                    </div>
                    <span class="tabular-nums" style="font-weight:600; font-size:0.95rem;">${formatINR(mrp)}</span>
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
          })
          .join('')}
      </section>
    </div>
  `;

  root.querySelectorAll('[data-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeCategory = btn.getAttribute('data-cat') || 'All';
      renderCatalog();
    });
  });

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

function renderProductDetail() {
  const root = document.getElementById('mainView');
  if (!root || !selectedProduct) return;

  const p = selectedProduct;
  const cat = (p.category_name || 'Ayurvedic Formulation').trim();
  const desc = buildDescription(p);
  const variants = p.variants || [];
  const batch = selectedBatch || variants?.[0]?.batches?.[0] || null;

  root.innerHTML = `
    <div class="fade-in" style="display:flex; flex-direction:column; gap:18px;">
      <div>
        <button class="btn" id="backToCatalogBtn">← Back to Catalog</button>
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
            <div class="tabular-nums" style="font-size:1.75rem; font-weight:700;">${formatINR(p.mrp ?? batch?.mrp ?? 0)}</div>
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

  document.getElementById('backToCatalogBtn')?.addEventListener('click', () => {
    activeView = 'catalog';
    render();
  });
}

function renderAbout() {
  const root = document.getElementById('mainView');
  if (!root) return;
  root.innerHTML = `
    <section class="squircle fade-in">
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
          <div style="font-size:0.82rem; color:var(--muted); margin-top:4px;">Phone: 06822-273304 / +91 94393 33304<br/>Email: Utkal_chem@yahoo.co.in</div>
        </div>
      </div>
    </section>
  `;
}

function render() {
  document.querySelectorAll('[data-nav]').forEach((b) => {
    const target = b.getAttribute('data-nav');
    b.classList.toggle('active', target === activeView || (activeView === 'product' && target === 'catalog'));
  });
  if (activeView === 'product') renderProductDetail();
  else if (activeView === 'about') renderAbout();
  else renderCatalog();
}

async function boot() {
  initTheme();

  // Load fallback first for instant render, then refresh live from mac.faizal.uk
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
  searchInput?.addEventListener('input', (e) => {
    searchQuery = e.target.value || '';
    if (activeView !== 'catalog') activeView = 'catalog';
    renderCatalog();
  });

  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput?.focus();
    }
  });

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeView = btn.getAttribute('data-nav') || 'catalog';
      render();
    });
  });

  document.getElementById('brandHomeBtn')?.addEventListener('click', () => {
    activeView = 'catalog';
    render();
  });
}

boot();
