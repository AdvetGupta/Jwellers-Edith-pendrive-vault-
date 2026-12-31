const INSTANT_BILLING_SCREEN = {
  _subTab: 'form', // 'form' | 'history'
  _editingId: null,
  _invoiceNumber: '',
  _billType: 'non_gst',
  _billDate: new Date().toISOString().split('T')[0],
  _customerName: '',
  _customerPhone: '',
  _customerAddress: '',
  _paymentMethod: 'cash',
  _paymentReference: '',
  _notes: '',
  _gstRate: 3.0,
  _roundOff: 0,
  _items: [],
  _products: [],
  _history: [],
  _historySearch: '',
  _historyStatus: 'all',
  _isSaving: false,

  _r2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  },

  _emptyItem() {
    return {
      item_type: 'manual',
      product_id: null,
      description: '',
      metal: '',
      purity: '',
      gross_weight: '',
      net_weight: '',
      making_charge: 0,
      today_rate: 0,
      price: 0,
      quantity: 1,
      discount_amount: 0,
      discount_percentage: 0,
      total: 0
    };
  },

  async mount(containerEl, gstRate = 3.0) {
    this._container = containerEl;
    this._gstRate = gstRate || 3.0;
    if (this._items.length === 0) this._items = [this._emptyItem()];
    if (!this._editingId && !this._invoiceNumber) {
      this._invoiceNumber = await API.invoke('instantBill:nextNumber').catch(() => `INST-${new Date().getFullYear()}-0001`);
    }
    try {
      const pRes = await API.invoke('product:search', { page: 1, pageSize: 5000, is_active: true, in_stock: true });
      this._products = (pRes && pRes.data) ? pRes.data : [];
    } catch (_) {
      this._products = [];
    }
    this._render();
  },

  _render() {
    const el = this._container;
    if (!el) return;

    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-sm ${this._subTab === 'form' ? 'btn-primary' : 'btn-outline'}" id="ib-tab-form">
            ${this._editingId ? '✏️ Editing Instant Bill' : '➕ New Instant Bill'}
          </button>
          <button type="button" class="btn btn-sm ${this._subTab === 'history' ? 'btn-primary' : 'btn-outline'}" id="ib-tab-history">
            📋 History / Records
          </button>
        </div>
        ${this._subTab === 'form' ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm btn-outline" id="ib-switch-customer" title="Keep typed items and move to Customer Bill for credit / Khata dues">↗ Switch to Customer Bill</button>
            ${this._editingId ? `<button type="button" class="btn btn-sm btn-secondary" id="ib-cancel-edit">Cancel Edit</button>` : ''}
          </div>
        ` : ''}
      </div>
      <div id="ib-body"></div>
      <div id="ib-modal-container"></div>
    `;

    document.getElementById('ib-tab-form')?.addEventListener('click', () => {
      this._subTab = 'form';
      this._render();
    });
    document.getElementById('ib-tab-history')?.addEventListener('click', async () => {
      this._subTab = 'history';
      this._render();
      await this._loadHistory();
    });
    document.getElementById('ib-switch-customer')?.addEventListener('click', () => {
      if (typeof BILLING_SCREEN !== 'undefined') {
        BILLING_SCREEN.switchFromInstantToCustomer(this._items.map(it => ({ ...it })));
      }
    });
    document.getElementById('ib-cancel-edit')?.addEventListener('click', async () => {
      await this._resetForm();
      this._render();
    });

    if (this._subTab === 'form') {
      this._renderForm();
    } else {
      this._renderHistoryShell();
      this._loadHistory();
    }
  },

  async _resetForm() {
    this._editingId = null;
    this._billDate = new Date().toISOString().split('T')[0];
    this._customerName = '';
    this._customerPhone = '';
    this._customerAddress = '';
    this._paymentMethod = 'cash';
    this._paymentReference = '';
    this._notes = '';
    this._roundOff = 0;
    this._items = [this._emptyItem()];
    this._invoiceNumber = await API.invoke('instantBill:nextNumber').catch(() => `INST-${new Date().getFullYear()}-0001`);
  },

  _renderForm() {
    const body = document.getElementById('ib-body');
    if (!body) return;

    const halfGst = this._billType === 'gst' ? (this._gstRate / 2).toFixed(2) : '0.00';
    body.innerHTML = `
      <div class="bill-section" style="padding:16px;margin-bottom:14px;">
        <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(170px, 1fr));gap:12px;">
          <div>
            <label class="form-label" style="font-size:12px;font-weight:600;">Instant Bill No.</label>
            <input type="text" class="form-control" id="ib-inv-no" value="${this._escape(this._invoiceNumber)}" ${this._editingId ? 'readonly' : ''}>
          </div>
          <div>
            <label class="form-label" style="font-size:12px;font-weight:600;">Bill Date</label>
            <input type="date" class="form-control" id="ib-date" value="${this._escape(this._billDate)}">
          </div>
          <div>
            <label class="form-label" style="font-size:12px;font-weight:600;">Bill Type</label>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-sm ${this._billType === 'non_gst' ? 'btn-primary' : 'btn-outline'}" id="ib-type-nongst" style="flex:1">Non-GST</button>
              <button type="button" class="btn btn-sm ${this._billType === 'gst' ? 'btn-primary' : 'btn-outline'}" id="ib-type-gst" style="flex:1">GST</button>
            </div>
          </div>
          <div>
            <label class="form-label" style="font-size:12px;font-weight:600;">Buyer Name (optional)</label>
            <input type="text" class="form-control" id="ib-cust-name" placeholder="Walk-in Customer" value="${this._escape(this._customerName)}">
          </div>
          <div>
            <label class="form-label" style="font-size:12px;font-weight:600;">Phone (optional)</label>
            <input type="tel" class="form-control" id="ib-cust-phone" placeholder="Optional phone" value="${this._escape(this._customerPhone)}">
          </div>
          <div>
            <label class="form-label" style="font-size:12px;font-weight:600;">City / Address (optional)</label>
            <input type="text" class="form-control" id="ib-cust-addr" placeholder="City or address" value="${this._escape(this._customerAddress)}">
          </div>
        </div>
        <div style="font-size:11.5px;color:var(--text-muted);margin-top:8px;">
          Walk-in counter bill — does <strong>not</strong> create a Customer or Khata record. Saves directly to your storage drive when finalized.
        </div>
      </div>

      <div class="bill-section" style="padding:16px;margin-bottom:14px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <h3 style="margin:0;font-size:15px;">Items</h3>
          <button type="button" class="btn btn-sm btn-secondary" id="ib-add-item">+ Add Item</button>
        </div>
        <div class="bill-table-wrap">
          <table class="bill-items-table" id="ib-items-table">
            <thead>
              <tr>
                <th style="width:85px">Type</th>
                <th style="width:180px">Product / Description</th>
                <th style="width:80px">Metal</th>
                <th style="width:65px">Purity</th>
                <th style="width:70px">Gross Wt</th>
                <th style="width:70px">Net Wt</th>
                <th style="width:75px">Mkg Chg</th>
                <th style="width:75px">Today Rate</th>
                <th style="width:55px">Qty</th>
                <th style="width:70px">Disc (₹)</th>
                <th style="width:90px">Total</th>
                <th style="width:32px"></th>
              </tr>
            </thead>
            <tbody id="ib-items-tbody"></tbody>
          </table>
        </div>
        <datalist id="ib-product-list">
          ${this._products.map(p => `<option value="${this._escape(p.product_name)}" data-id="${p.id}">Stock: ${p.quantity_in_stock ?? 0}</option>`).join('')}
        </datalist>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(280px, 1fr));gap:14px;">
        <div class="bill-section" style="padding:16px;">
          <h3 style="margin:0 0 10px;font-size:15px;">Payment (Paid in Full)</h3>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px;">
            <div>
              <label class="form-label" style="font-size:12px;">Payment Method</label>
              <select class="form-control" id="ib-pay-method">
                <option value="cash" ${this._paymentMethod === 'cash' ? 'selected' : ''}>Cash</option>
                <option value="upi" ${this._paymentMethod === 'upi' ? 'selected' : ''}>UPI</option>
                <option value="card" ${this._paymentMethod === 'card' ? 'selected' : ''}>Card</option>
                <option value="other" ${this._paymentMethod === 'other' ? 'selected' : ''}>Other</option>
              </select>
            </div>
            <div>
              <label class="form-label" style="font-size:12px;">Ref (UPI/Card)</label>
              <input type="text" class="form-control" id="ib-pay-ref" placeholder="Optional" value="${this._escape(this._paymentReference)}">
            </div>
          </div>
          <div>
            <label class="form-label" style="font-size:12px;">Notes</label>
            <textarea class="form-control" id="ib-notes" rows="2" placeholder="Optional notes...">${this._escape(this._notes)}</textarea>
          </div>
          <div style="font-size:11.5px;color:var(--text-muted);margin-top:8px;">
            Need credit / partial dues? Click <strong>Switch to Customer Bill</strong> above.
          </div>
        </div>

        <div class="bill-section" style="padding:16px;">
          <div class="bill-summary-grid" style="max-width:100%;">
            <div class="bill-summary-row"><span>Subtotal</span><span id="ib-sum-subtotal">₹0.00</span></div>
            <div class="bill-summary-row"><span>Making Charges</span><span id="ib-sum-making">₹0.00</span></div>
            <div class="bill-summary-row"><span>Discount</span><span id="ib-sum-discount">₹0.00</span></div>
            ${this._billType === 'gst' ? `
              <div class="bill-summary-row"><span>Taxable Amount</span><span id="ib-sum-taxable">₹0.00</span></div>
              <div class="bill-summary-row"><span>CGST (${halfGst}%)</span><span id="ib-sum-cgst">₹0.00</span></div>
              <div class="bill-summary-row"><span>SGST (${halfGst}%)</span><span id="ib-sum-sgst">₹0.00</span></div>
            ` : ''}
            <div class="bill-summary-row">
              <span>Round Off</span>
              <input type="number" class="form-control bill-round-off" id="ib-round-off" value="${this._roundOff}" step="0.01">
            </div>
            <div class="bill-summary-row bill-summary-total"><span>Grand Total</span><span id="ib-sum-grand">₹0.00</span></div>
            <div class="bill-summary-row" style="color:var(--success, #27ae60);"><span>Amount Paid</span><span id="ib-sum-paid">− ₹0.00</span></div>
            <div class="bill-summary-row" style="border-top:1px solid var(--border);padding-top:6px;margin-top:4px;font-weight:700;"><span>Balance Due</span><span id="ib-sum-balance">₹0.00</span></div>
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:14px;">
            <button type="button" class="btn btn-secondary" id="ib-preview-btn" style="flex:1;font-weight:600;padding:10px;">
              Preview
            </button>
            <button type="button" class="btn btn-primary" id="ib-save-btn" style="flex:1.4;font-weight:700;padding:10px;">
              ${this._editingId ? 'Save Changes' : 'Save Bill'}
            </button>
          </div>
        </div>
      </div>
    `;

    this._renderItems();
    this._bindFormEvents();
    this._recalc();
  },

  _renderItems() {
    const tbody = document.getElementById('ib-items-tbody');
    if (!tbody) return;
    tbody.innerHTML = this._items.map((it, idx) => {
      const isInv = it.item_type === 'inventory';
      return `
      <tr class="bill-item-row" data-idx="${idx}">
        <td>
          <select class="form-control ib-item-type">
            <option value="inventory" ${isInv ? 'selected' : ''}>Inventory</option>
            <option value="manual" ${!isInv ? 'selected' : ''}>Manual</option>
          </select>
        </td>
        <td>
          <input type="text" class="form-control ib-item-desc" ${isInv ? 'list="ib-product-list"' : ''} placeholder="${isInv ? 'Search / select product...' : 'Enter description...'}" value="${this._escape(it.description)}">
        </td>
        <td>
          <input type="text" class="form-control ib-item-metal" value="${this._escape(it.metal || '')}" placeholder="Metal" list="ib-metal-list-${idx}">
          <datalist id="ib-metal-list-${idx}">
            <option value="Gold">
            <option value="Silver">
            <option value="Platinum">
            <option value="Palladium">
            <option value="Rose Gold">
            <option value="White Gold">
            <option value="Yellow Gold">
            <option value="KDM Gold">
            <option value="Hallmark Gold">
            <option value="Diamond">
            <option value="Copper">
            <option value="Brass">
            <option value="Stainless Steel">
          </datalist>
        </td>
        <td><input type="text" class="form-control ib-item-purity" value="${this._escape(it.purity || '')}" placeholder="Purity"></td>
        <td><input type="number" class="form-control ib-item-gross-wt" step="0.001" min="0" value="${this._escape(String(it.gross_weight ?? ''))}" placeholder="0"></td>
        <td><input type="number" class="form-control ib-item-net-wt" step="0.001" min="0" value="${this._escape(String(it.net_weight ?? ''))}" placeholder="0"></td>
        <td><input type="number" class="form-control ib-item-making" step="0.01" min="0" value="${it.making_charge || 0}" placeholder="0"></td>
        <td><input type="number" class="form-control ib-item-today-rate" step="0.01" min="0" value="${it.today_rate || 0}" placeholder="0"></td>
        <td><input type="number" class="form-control ib-item-qty" step="1" min="1" value="${it.quantity || 1}" placeholder="1"></td>
        <td><input type="number" class="form-control ib-item-disc" step="1" min="0" value="${it.discount_amount || 0}" placeholder="0"></td>
        <td><span class="item-total ib-item-total">₹${this._r2(it.total).toFixed(2)}</span></td>
        <td>${this._items.length > 1 ? `<button type="button" class="btn btn-sm btn-danger ib-item-del" title="Remove">×</button>` : ''}</td>
      </tr>
    `;
    }).join('');

    tbody.querySelectorAll('tr').forEach(tr => {
      const idx = parseInt(tr.dataset.idx, 10);
      const it = this._items[idx];
      if (!it) return;

      tr.querySelector('.ib-item-type')?.addEventListener('change', (e) => {
        it.item_type = e.target.value;
        it.product_id = null;
        if (it.item_type === 'manual') {
          it.description = '';
          it.metal = '';
          it.purity = '';
          it.gross_weight = '';
          it.net_weight = '';
          it.today_rate = 0;
          it.price = 0;
        }
        this._renderItems();
        this._recalc();
      });

      tr.querySelector('.ib-item-desc')?.addEventListener('input', (e) => {
        it.description = e.target.value;
        if (it.item_type === 'inventory') {
          const match = this._products.find(p => p.product_name.toLowerCase() === it.description.trim().toLowerCase());
          if (match) {
            it.product_id = match.id;
            it.metal = match.metal || '';
            it.purity = match.purity || '';
            it.gross_weight = match.gross_weight ?? '';
            it.net_weight = match.net_weight ?? '';
            it.making_charge = parseFloat(match.making_charge) || 0;
            it.today_rate = parseFloat(match.selling_price) || 0;
            tr.querySelector('.ib-item-metal').value = it.metal;
            tr.querySelector('.ib-item-purity').value = it.purity;
            tr.querySelector('.ib-item-gross-wt').value = it.gross_weight;
            tr.querySelector('.ib-item-net-wt').value = it.net_weight;
            tr.querySelector('.ib-item-making').value = it.making_charge;
            tr.querySelector('.ib-item-today-rate').value = it.today_rate;
          } else {
            it.product_id = null;
          }
        }
        this._recalc();
      });

      tr.querySelector('.ib-item-metal')?.addEventListener('input', (e) => { it.metal = e.target.value; });
      tr.querySelector('.ib-item-purity')?.addEventListener('input', (e) => { it.purity = e.target.value; });
      tr.querySelector('.ib-item-gross-wt')?.addEventListener('input', (e) => { it.gross_weight = e.target.value; this._recalc(); });
      tr.querySelector('.ib-item-net-wt')?.addEventListener('input', (e) => { it.net_weight = e.target.value; this._recalc(); });
      tr.querySelector('.ib-item-making')?.addEventListener('input', (e) => { it.making_charge = parseFloat(e.target.value) || 0; this._recalc(); });
      tr.querySelector('.ib-item-today-rate')?.addEventListener('input', (e) => { it.today_rate = parseFloat(e.target.value) || 0; this._recalc(); });
      tr.querySelector('.ib-item-qty')?.addEventListener('input', (e) => { it.quantity = parseFloat(e.target.value) || 1; this._recalc(); });
      tr.querySelector('.ib-item-disc')?.addEventListener('input', (e) => { it.discount_amount = parseFloat(e.target.value) || 0; this._recalc(); });
      tr.querySelector('.ib-item-del')?.addEventListener('click', () => {
        if (this._items.length === 1) {
          this._items = [this._emptyItem()];
        } else {
          this._items.splice(idx, 1);
        }
        this._renderItems();
        this._recalc();
      });
    });
  },

  _bindFormEvents() {
    document.getElementById('ib-inv-no')?.addEventListener('input', (e) => { this._invoiceNumber = e.target.value; });
    document.getElementById('ib-date')?.addEventListener('change', (e) => { this._billDate = e.target.value; });
    document.getElementById('ib-cust-name')?.addEventListener('input', (e) => { this._customerName = e.target.value; });
    document.getElementById('ib-cust-phone')?.addEventListener('input', (e) => { this._customerPhone = e.target.value; });
    document.getElementById('ib-cust-addr')?.addEventListener('input', (e) => { this._customerAddress = e.target.value; });
    document.getElementById('ib-pay-method')?.addEventListener('change', (e) => { this._paymentMethod = e.target.value; });
    document.getElementById('ib-pay-ref')?.addEventListener('input', (e) => { this._paymentReference = e.target.value; });
    document.getElementById('ib-notes')?.addEventListener('input', (e) => { this._notes = e.target.value; });
    document.getElementById('ib-round-off')?.addEventListener('input', (e) => { this._roundOff = parseFloat(e.target.value) || 0; this._recalc(); });

    document.getElementById('ib-type-nongst')?.addEventListener('click', () => { this._billType = 'non_gst'; this._renderForm(); });
    document.getElementById('ib-type-gst')?.addEventListener('click', () => { this._billType = 'gst'; this._renderForm(); });
    document.getElementById('ib-add-item')?.addEventListener('click', () => {
      this._items.push(this._emptyItem());
      this._renderItems();
      this._recalc();
    });
    document.getElementById('ib-preview-btn')?.addEventListener('click', () => this._preview());
    document.getElementById('ib-save-btn')?.addEventListener('click', () => this._save());
  },

  _recalc() {
    const halfGst = this._billType === 'gst' ? this._gstRate / 2 : 0;
    let subtotal = 0, makingTotal = 0, discountTotal = 0, taxableTotal = 0, cgstTotal = 0, sgstTotal = 0;

    const rows = document.querySelectorAll('#ib-items-tbody tr');
    this._items.forEach((it, idx) => {
      const netWt = parseFloat(it.net_weight) || 0;
      const todayRate = parseFloat(it.today_rate) || 0;
      const price = netWt * todayRate;
      const qty = parseFloat(it.quantity) || 1;
      const making = parseFloat(it.making_charge) || 0;
      const discAmt = parseFloat(it.discount_amount) || 0;
      const base = this._r2(price * qty);
      const discPct = base > 0 ? (discAmt / base * 100) : 0;
      const taxable = this._billType === 'gst' ? this._r2(Math.max(0, base + making - discAmt)) : 0;
      const cgst = this._billType === 'gst' ? this._r2(taxable * (halfGst / 100)) : 0;
      const sgst = this._billType === 'gst' ? this._r2(taxable * (halfGst / 100)) : 0;
      const lineTotal = this._billType === 'gst'
        ? this._r2(taxable + cgst + sgst)
        : this._r2(Math.max(0, base + making - discAmt));

      it.price = price;
      it.discount_percentage = discPct;
      it.discount_amount = discAmt;
      it.taxable_amount = taxable;
      it.cgst_rate = halfGst;
      it.sgst_rate = halfGst;
      it.cgst_amount = cgst;
      it.sgst_amount = sgst;
      it.total = lineTotal;

      subtotal = this._r2(subtotal + base);
      makingTotal = this._r2(makingTotal + making);
      discountTotal = this._r2(discountTotal + discAmt);
      taxableTotal = this._r2(taxableTotal + taxable);
      cgstTotal = this._r2(cgstTotal + cgst);
      sgstTotal = this._r2(sgstTotal + sgst);

      if (rows[idx]) {
        const totEl = rows[idx].querySelector('.ib-item-total');
        if (totEl) totEl.textContent = `₹${lineTotal.toFixed(2)}`;
      }
    });

    const roundOff = this._r2(this._roundOff);
    const grandTotal = this._billType === 'gst'
      ? this._r2(taxableTotal + cgstTotal + sgstTotal + roundOff)
      : this._r2(subtotal + makingTotal - discountTotal + roundOff);

    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    set('ib-sum-subtotal', `₹${subtotal.toFixed(2)}`);
    set('ib-sum-making', `₹${makingTotal.toFixed(2)}`);
    set('ib-sum-discount', `₹${discountTotal.toFixed(2)}`);
    set('ib-sum-taxable', `₹${taxableTotal.toFixed(2)}`);
    set('ib-sum-cgst', `₹${cgstTotal.toFixed(2)}`);
    set('ib-sum-sgst', `₹${sgstTotal.toFixed(2)}`);
    set('ib-sum-grand', `₹${grandTotal.toFixed(2)}`);
    set('ib-sum-paid', `− ₹${grandTotal.toFixed(2)}`);
    set('ib-sum-balance', '₹0.00');

    this._lastTotals = { subtotal, makingTotal, discountTotal, taxableTotal, cgstTotal, sgstTotal, roundOff, grandTotal, halfGst };
  },

  async _save() {
    if (this._isSaving) return;
    this._recalc();
    const t = this._lastTotals;
    const validItems = this._items.filter(it => it.description && it.description.trim().length > 0);
    if (validItems.length === 0) {
      if (typeof Toast !== 'undefined') Toast.error('Add at least one item with a description.');
      return;
    }

    const payload = {
      invoice_number: this._invoiceNumber.trim() || undefined,
      bill_type: this._billType,
      bill_date: this._billDate,
      customer_name: this._customerName.trim() || 'Walk-in Customer',
      customer_phone: this._customerPhone.trim() || null,
      customer_address: this._customerAddress.trim() || null,
      subtotal: t.subtotal,
      discount_percentage: t.subtotal > 0 ? (t.discountTotal / t.subtotal * 100) : 0,
      discount_amount: t.discountTotal,
      making_charge_total: t.makingTotal,
      stone_charge_total: 0,
      wastage_total: 0,
      taxable_amount: t.taxableTotal,
      cgst_rate: t.halfGst,
      sgst_rate: t.halfGst,
      igst_rate: 0,
      cgst_amount: t.cgstTotal,
      sgst_amount: t.sgstTotal,
      igst_amount: 0,
      tax_total: this._r2(t.cgstTotal + t.sgstTotal),
      round_off: t.roundOff,
      grand_total: t.grandTotal,
      payment_method: this._paymentMethod,
      payment_reference: this._paymentReference.trim() || null,
      notes: this._notes.trim() || null,
      items: validItems.map(it => ({
        item_type: it.item_type,
        product_id: it.item_type === 'inventory' ? it.product_id : null,
        description: it.description.trim(),
        metal: it.metal || null,
        purity: it.purity || null,
        gross_weight: it.gross_weight !== '' ? parseFloat(it.gross_weight) || null : null,
        net_weight: it.net_weight !== '' ? parseFloat(it.net_weight) || null : null,
        making_charge: parseFloat(it.making_charge) || 0,
        wastage_percentage: parseFloat(it.today_rate) || 0,
        wastage_amount: 0,
        rate: parseFloat(it.price) || 0,
        quantity: parseFloat(it.quantity) || 1,
        discount_percentage: parseFloat(it.discount_percentage) || 0,
        discount_amount: parseFloat(it.discount_amount) || 0,
        taxable_amount: parseFloat(it.taxable_amount) || 0,
        cgst_rate: parseFloat(it.cgst_rate) || 0,
        sgst_rate: parseFloat(it.sgst_rate) || 0,
        cgst_amount: parseFloat(it.cgst_amount) || 0,
        sgst_amount: parseFloat(it.sgst_amount) || 0,
        total: parseFloat(it.total) || 0
      }))
    };

    const btn = document.getElementById('ib-save-btn');
    this._isSaving = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Saving to Drive...'; }
    try {
      const saved = this._editingId
        ? await API.invoke('instantBill:update', { id: this._editingId, data: payload })
        : await API.invoke('instantBill:create', payload);
      if (typeof Toast !== 'undefined') Toast.success(`Bill ${saved.invoice_number} saved to drive!`);
      await this._resetForm();
      this._render();
    } catch (err) {
      alert('Failed to save instant bill: ' + err.message);
    } finally {
      this._isSaving = false;
      if (btn) { btn.disabled = false; btn.textContent = this._editingId ? 'Save Changes' : 'Save Bill'; }
    }
  },

  async _preview() {
    this._recalc();
    const t = this._lastTotals;
    const validItems = this._items.filter(it => it.description && it.description.trim().length > 0);
    if (validItems.length === 0) {
      if (typeof Toast !== 'undefined') Toast.error('Add at least one item with a description to preview.');
      return;
    }
    const settings = await API.invoke('settings:get').catch(() => ({}));
    this._printBill({
      settings,
      invoice_number: this._invoiceNumber.trim() || `INST-${new Date().getFullYear()}-0001`,
      bill_type: this._billType,
      bill_date: this._billDate,
      customer_name: this._customerName.trim() || 'Walk-in Customer',
      customer_phone: this._customerPhone.trim() || null,
      customer_address: this._customerAddress.trim() || null,
      subtotal: t.subtotal,
      discount_amount: t.discountTotal,
      making_charge_total: t.makingTotal,
      taxable_amount: t.taxableTotal,
      cgst_rate: t.halfGst,
      sgst_rate: t.halfGst,
      cgst_amount: t.cgstTotal,
      sgst_amount: t.sgstTotal,
      round_off: t.roundOff,
      grand_total: t.grandTotal,
      paid_amount: t.grandTotal,
      payment_method: this._paymentMethod,
      notes: this._notes.trim() || null,
      status: 'active',
      items: validItems.map(it => ({
        description: it.description.trim(),
        metal: it.metal || '',
        purity: it.purity || '',
        gross_weight: it.gross_weight,
        net_weight: it.net_weight,
        wastage_percentage: parseFloat(it.today_rate) || 0,
        rate: parseFloat(it.price) || 0,
        quantity: parseFloat(it.quantity) || 1,
        making_charge: parseFloat(it.making_charge) || 0,
        total: parseFloat(it.total) || 0
      }))
    });
  },

  _renderHistoryShell() {
    const body = document.getElementById('ib-body');
    if (!body) return;
    body.innerHTML = `
      <div class="bill-section" style="padding:14px;margin-bottom:12px;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <input type="text" class="form-control" id="ib-hist-search" placeholder="Search invoice, buyer name, phone..." value="${this._escape(this._historySearch)}" style="flex:1;min-width:220px;">
          <select class="form-control" id="ib-hist-status" style="width:140px;">
            <option value="all" ${this._historyStatus === 'all' ? 'selected' : ''}>All Status</option>
            <option value="active" ${this._historyStatus === 'active' ? 'selected' : ''}>Active</option>
            <option value="cancelled" ${this._historyStatus === 'cancelled' ? 'selected' : ''}>Cancelled</option>
          </select>
          <button type="button" class="btn btn-sm btn-primary" id="ib-hist-go">Search</button>
        </div>
      </div>
      <div class="bill-section" style="padding:0;overflow:hidden;">
        <table class="data-table">
          <thead>
            <tr>
              <th>Invoice #</th>
              <th>Date</th>
              <th>Buyer</th>
              <th>Type</th>
              <th class="amt">Total</th>
              <th>Method</th>
              <th>Status</th>
              <th style="width:230px;">Actions</th>
            </tr>
          </thead>
          <tbody id="ib-hist-tbody"><tr><td colspan="8" style="text-align:center;padding:20px;">Loading...</td></tr></tbody>
        </table>
      </div>
    `;
    document.getElementById('ib-hist-go')?.addEventListener('click', () => {
      this._historySearch = document.getElementById('ib-hist-search')?.value.trim() || '';
      this._historyStatus = document.getElementById('ib-hist-status')?.value || 'all';
      this._loadHistory();
    });
    document.getElementById('ib-hist-search')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this._historySearch = e.target.value.trim();
        this._loadHistory();
      }
    });
    document.getElementById('ib-hist-status')?.addEventListener('change', (e) => {
      this._historyStatus = e.target.value;
      this._loadHistory();
    });
  },

  async _loadHistory() {
    const tbody = document.getElementById('ib-hist-tbody');
    if (!tbody) return;
    try {
      const res = await API.invoke('instantBill:search', {
        search: this._historySearch || undefined,
        status: this._historyStatus,
        page: 1,
        pageSize: 200
      });
      this._history = (res && res.data) ? res.data : [];
      if (this._history.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" class="table-empty">No instant bills found</td></tr>';
        return;
      }
      const canCancel = APP_STATE.hasPermission('bill.cancel');
      tbody.innerHTML = this._history.map(b => `
        <tr>
          <td><strong>${this._escape(b.invoice_number)}</strong></td>
          <td>${this._escape(b.bill_date || '')}</td>
          <td>${this._escape(b.customer_name || 'Walk-in Customer')}${b.customer_phone ? `<div style="font-size:11px;color:var(--text-muted);">${this._escape(b.customer_phone)}</div>` : ''}${b.customer_address ? `<div style="font-size:11px;color:var(--text-muted);">${this._escape(b.customer_address)}</div>` : ''}</td>
          <td>${this._escape((b.bill_type || '').toUpperCase())}</td>
          <td class="amt" style="font-weight:700;">₹${this._r2(b.grand_total).toFixed(2)}</td>
          <td>${this._escape((b.payment_method || '').toUpperCase())}</td>
          <td><span class="badge ${b.status === 'active' ? 'badge-success' : 'badge-danger'}">${this._escape(b.status)}</span></td>
          <td>
            <div class="cell-actions">
              <button type="button" class="btn btn-sm btn-secondary ib-act-print" data-id="${b.id}">Print</button>
              ${b.status === 'active' ? `<button type="button" class="btn btn-sm btn-secondary ib-act-edit" data-id="${b.id}">Edit</button>` : ''}
              ${b.status === 'active' && canCancel ? `<button type="button" class="btn btn-sm btn-outline ib-act-cancel" data-id="${b.id}" data-inv="${this._escape(b.invoice_number)}">Cancel</button>` : ''}
              ${canCancel ? `<button type="button" class="btn btn-sm btn-danger ib-act-del" data-id="${b.id}" data-inv="${this._escape(b.invoice_number)}">×</button>` : ''}
            </div>
          </td>
        </tr>
      `).join('');

      tbody.querySelectorAll('.ib-act-print').forEach(btn => btn.addEventListener('click', async (e) => {
        const id = parseInt(e.currentTarget.dataset.id, 10);
        try {
          const bill = await API.invoke('instantBill:getById', { id });
          if (bill) this._printBill(bill);
        } catch (err) { alert('Print failed: ' + err.message); }
      }));

      tbody.querySelectorAll('.ib-act-edit').forEach(btn => btn.addEventListener('click', async (e) => {
        const id = parseInt(e.currentTarget.dataset.id, 10);
        try {
          const bill = await API.invoke('instantBill:getById', { id });
          this._editingId = bill.id;
          this._invoiceNumber = bill.invoice_number;
          this._billType = bill.bill_type;
          this._billDate = bill.bill_date;
          this._customerName = bill.customer_name || '';
          this._customerPhone = bill.customer_phone || '';
          this._customerAddress = bill.customer_address || '';
          this._paymentMethod = bill.payment_method || 'cash';
          this._paymentReference = bill.payment_reference || '';
          this._notes = bill.notes || '';
          this._roundOff = bill.round_off || 0;
          this._items = (bill.items || []).map(it => {
            const netWt = parseFloat(it.net_weight) || 0;
            const storedRate = parseFloat(it.wastage_percentage) || 0;
            const todayRate = storedRate > 0 ? storedRate : (netWt > 0 && it.rate ? this._r2(it.rate / netWt) : 0);
            return {
              item_type: it.item_type,
              product_id: it.product_id,
              description: it.description,
              metal: it.metal || '',
              purity: it.purity || '',
              gross_weight: it.gross_weight ?? '',
              net_weight: it.net_weight ?? '',
              making_charge: it.making_charge || 0,
              today_rate: todayRate,
              price: it.rate || 0,
              quantity: it.quantity || 1,
              discount_amount: it.discount_amount || 0,
              discount_percentage: it.discount_percentage || 0,
              total: it.total || 0
            };
          });
          if (this._items.length === 0) this._items = [this._emptyItem()];
          this._subTab = 'form';
          this._render();
        } catch (err) { alert('Could not load bill: ' + err.message); }
      }));

      tbody.querySelectorAll('.ib-act-cancel').forEach(btn => btn.addEventListener('click', async (e) => {
        const id = parseInt(e.currentTarget.dataset.id, 10);
        const inv = e.currentTarget.dataset.inv;
        if (!confirm(`Cancel instant bill ${inv}? Inventory stock will be restored.`)) return;
        try {
          await API.invoke('instantBill:cancel', { id, data: { reason: 'Cancelled from Instant Bill History' } });
          if (typeof Toast !== 'undefined') Toast.info(`Cancelled ${inv} and restored stock.`);
          await this._loadHistory();
        } catch (err) { alert('Cancel failed: ' + err.message); }
      }));

      tbody.querySelectorAll('.ib-act-del').forEach(btn => btn.addEventListener('click', async (e) => {
        const id = parseInt(e.currentTarget.dataset.id, 10);
        const inv = e.currentTarget.dataset.inv;
        if (!confirm(`Permanently delete instant bill ${inv}? Stock will be restored if active.`)) return;
        try {
          await API.invoke('instantBill:delete', { id });
          if (typeof Toast !== 'undefined') Toast.success(`Deleted ${inv}`);
          await this._loadHistory();
        } catch (err) { alert('Delete failed: ' + err.message); }
      }));
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="8" style="color:#e74c3c;text-align:center;padding:16px;">${this._escape(err.message)}</td></tr>`;
    }
  },

  _printBill(bill) {
    const w = window.open('', '_blank', 'width=900,height=700');
    if (!w) { if (typeof Toast !== 'undefined') Toast.error('Popup blocked. Allow popups to print.'); return; }
    const s = bill.settings || {};
    const items = bill.items || [];
    const gt = this._r2(bill.grand_total);
    const paid = this._r2(bill.paid_amount);
    const bal = this._r2(gt - paid);
    w.document.write(`
      <!DOCTYPE html><html><head>
      <title>Invoice - ${this._escape(bill.invoice_number)}</title>
      <style>
        body { font-family: 'Segoe UI', Arial, sans-serif; margin: 0; padding: 20px; color: #333; }
        .invoice { max-width: 800px; margin: 0 auto; }
        .header { text-align: center; margin-bottom: 20px; padding-bottom: 14px; border-bottom: 2px solid #333; }
        .header h1 { margin: 0; font-size: 24px; }
        .header .sub { font-size: 12px; color: #666; }
        .info-row { display: flex; justify-content: space-between; margin-bottom: 16px; }
        table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
        th { background: #f5f5f5; padding: 8px; text-align: left; font-size: 12px; border-bottom: 2px solid #ddd; }
        td { padding: 8px; font-size: 13px; border-bottom: 1px solid #eee; }
        .amt { text-align: right; }
        .totals { width: 320px; margin-left: auto; }
        .totals-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 13px; }
        .totals-total { font-weight: bold; font-size: 15px; border-top: 2px solid #333; padding-top: 8px; margin-top: 6px; }
        .totals-net { font-weight: bold; font-size: 16px; border-top: 2px solid #333; border-bottom: 2px solid #333; padding: 8px 0; margin-top: 6px; }
        .footer { text-align: center; margin-top: 24px; font-size: 11px; color: #999; }
        @media print { body { padding: 0; } .no-print { display: none; } }
      </style></head><body>
      <div class="invoice">
        <div class="header">
          <h1>${this._escape(s.shop_name || 'Jwellers Edith')}</h1>
          <div class="sub">${this._escape(s.address || '')}${s.city ? ', ' + this._escape(s.city) : ''}${s.phone ? ' | Ph: ' + this._escape(s.phone) : ''}</div>
          ${bill.bill_type === 'gst' && s.gst_number ? `<div class="sub">GST: ${this._escape(s.gst_number)}</div>` : ''}
        </div>
        <div class="info-row">
          <div><strong>Bill To:</strong> ${this._escape(bill.customer_name || 'Walk-in Customer')}${bill.customer_phone ? `<br>Ph: ${this._escape(bill.customer_phone)}` : ''}${bill.customer_address ? `<br>Place: ${this._escape(bill.customer_address)}` : ''}</div>
          <div style="text-align:right"><strong>${this._escape(bill.invoice_number)}</strong><br>Date: ${this._escape(bill.bill_date || '')}<br>Type: ${this._escape((bill.bill_type || '').toUpperCase())}</div>
        </div>
        <table>
          <thead><tr><th>#</th><th>Description</th><th>Metal/Purity</th><th>Wt</th><th class="amt">Today Rate</th><th class="amt">Qty</th><th class="amt">Mkg</th><th class="amt">Total</th></tr></thead>
          <tbody>
            ${items.map((row, i) => {
              const netWt = Number(row.net_weight) || 0;
              const todayRate = Number(row.wastage_percentage) || (netWt > 0 && row.rate ? Number(row.rate) / netWt : 0);
              return `<tr>
              <td>${i + 1}</td>
              <td>${this._escape(row.description)}</td>
              <td>${this._escape(row.metal || '')} ${this._escape(row.purity || '')}</td>
              <td>${this._escape(String(row.net_weight || row.gross_weight || '-'))}</td>
              <td class="amt">${todayRate ? '₹' + todayRate.toFixed(2) : '-'}</td>
              <td class="amt">${row.quantity || 1}</td>
              <td class="amt">₹${Number(row.making_charge || 0).toFixed(2)}</td>
              <td class="amt">₹${Number(row.total || 0).toFixed(2)}</td>
            </tr>`;
            }).join('')}
          </tbody>
        </table>
        <div class="totals">
          <div class="totals-row"><span>Subtotal</span><span>₹${Number(bill.subtotal || 0).toFixed(2)}</span></div>
          <div class="totals-row"><span>Making Charges</span><span>₹${Number(bill.making_charge_total || 0).toFixed(2)}</span></div>
          <div class="totals-row"><span>Discount</span><span>₹${Number(bill.discount_amount || 0).toFixed(2)}</span></div>
          ${bill.bill_type === 'gst' ? `
            <div class="totals-row"><span>Taxable Amount</span><span>₹${Number(bill.taxable_amount || 0).toFixed(2)}</span></div>
            <div class="totals-row"><span>CGST (${Number(bill.cgst_rate || 0).toFixed(2)}%)</span><span>₹${Number(bill.cgst_amount || 0).toFixed(2)}</span></div>
            <div class="totals-row"><span>SGST (${Number(bill.sgst_rate || 0).toFixed(2)}%)</span><span>₹${Number(bill.sgst_amount || 0).toFixed(2)}</span></div>
          ` : ''}
          <div class="totals-row"><span>Round Off</span><span>${Number(bill.round_off || 0) >= 0 ? '+' : ''}${Number(bill.round_off || 0).toFixed(2)}</span></div>
          <div class="totals-row totals-total"><span>Grand Total</span><span>₹${gt.toFixed(2)}</span></div>
          <div class="totals-row" style="color:#27ae60;"><span>Amount Paid (${this._escape(String(bill.payment_method || 'cash').toUpperCase())})</span><span>− ₹${paid.toFixed(2)}</span></div>
          <div class="totals-row totals-net"><span>Balance Due</span><span>₹${bal.toFixed(2)}</span></div>
        </div>
        <div style="text-align:right;font-size:12px;color:#555;margin-top:10px;">
          Payment Status: <strong>PAID</strong>${bill.status === 'cancelled' ? ' | <strong style="color:#c0392b;">CANCELLED</strong>' : ''}
        </div>
        ${bill.notes ? `<div style="font-size:12px;color:#555;margin-top:8px;">Notes: ${this._escape(bill.notes)}</div>` : ''}
        <div class="footer"><p>Thank you for your business!</p><p>${this._escape(s.shop_name || '')}</p></div>
        <div class="no-print" style="text-align:center;margin-top:20px">
          <button onclick="window.print()" style="padding:8px 20px;font-size:14px;cursor:pointer">Print</button>
          <button onclick="window.close()" style="padding:8px 20px;font-size:14px;cursor:pointer">Close</button>
        </div>
      </div></body></html>
    `);
    w.document.close();
  },

  _escape(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
};

window.INSTANT_BILLING_SCREEN = INSTANT_BILLING_SCREEN;
