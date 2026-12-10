// ==UserScript==
// @name         Nexvia - Quote to PO Lines
// @namespace    lennox-nexvia
// @version      2.52
// @description  Import supplier quote lines into a Nexvia PO, or update an existing PO from the supplier invoice
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

(function () {
  'use strict';
  if (!/nexvia/i.test(location.hostname)) return;
  console.log('[Quote→PO] v2.52 starting on', location.href);

  // ---------- SETTINGS ----------
  const CFG = {
    cols: {
      description: 'Item Description',
      measure: 'Measure',
      unitCost: 'Unit Cost',
      quantity: 'Quantity',
      supplierRef: 'Supplier R',
      acct: 'Acct#',
      amount: 'Amount (Ex Tax)',
      tax: 'Tax',
      costCat: 'Cost Category',
      breakdown: 'Breakdown Type',
    },
    addRowText: 'Click To Add New Row',
    stepDelay: 300,               // ms between actions - increase if Nexvia is slow
    skipLine: /\b(sub\s*-?total|total|gst|tax|balance|amount due|deposit|page \d)/i,
  };

  // pdf.js is only loaded when you pick a PDF (keeps the script from failing to start)
  const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    return new Promise((res, rej) => {
      const sc = document.createElement('script');
      sc.src = PDFJS + 'pdf.min.js';
      sc.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
        res(window.pdfjsLib);
      };
      sc.onerror = () => rej(new Error('Could not load the PDF reader (blocked by network?). Paste the lines instead.'));
      document.head.appendChild(sc);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const num = (s) => {
    if (s == null) return NaN;
    const t = String(s).replace(/[$,\s]/g, '');
    return /^-?(\d+(\.\d+)?|\.\d+)$/.test(t) ? parseFloat(t) : NaN;
  };
  const isNum = (s) => !isNaN(num(s));
  const isUom = (s) => /^(ea|each|m|lm|l\/m|m2|m²|sqm|mm|pcs?|pc|no|nr|item|set|lot|kg|hr|hrs|len|lengths?|sht|sheet|box|pk|pack|roll)$/i.test(s);
  const near = (a, b) => Math.abs(a - b) <= Math.max(0.05, Math.abs(b) * 0.01);
  const cents = (a, b) => Math.abs(a - b) < 0.005;
  const r2 = (v) => Math.round(v * 100) / 100;
  const mk = (description, quantity, unitCost, measure) =>
    ({ description: description.trim(), quantity, unitCost, measure: measure || '', check: 'ok' });

  function gstSourceLabel(item) { return item.taxEvidence === 'user-confirmed' ? 'Confirmed GST' : item.gstCalculated ? 'Calculated GST' : 'PDF GST'; }

  // Explicit tax decisions apply only to the exact PDF bytes confirmed by the user.
  // A receipt without a GST statement must never inherit the PO's default tax setting.
  const confirmedReceiptTaxes = Object.freeze({
    '53f7281ec690a1a9e085f2763762fc1d1559a970709aa13d505c2e25e6059706': 'gst-included'
  });
  const receiptTaxChoices = new Map();
  function setReceiptTaxChoice(hash, treatment) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !['gst-included', 'no-gst'].includes(treatment)) throw new Error('Choose the receipt tax treatment before reading again.');
    receiptTaxChoices.set(hash, treatment);
  }
  async function readKingsBayReceipt(all, file) {
    try { return parseKingsBayReceipt(all); }
    catch (error) {
      if (!error.receiptTaxRequired) throw error;
      if (!file?.arrayBuffer || !globalThis.crypto?.subtle) throw new Error('This receipt has no GST statement. The PDF identity could not be checked for its tax confirmation. Read it in a secure browser window.');
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())), value => value.toString(16).padStart(2, '0')).join('');
      const treatment = receiptTaxChoices.get(hash) || confirmedReceiptTaxes[hash];
      if (treatment) return parseKingsBayReceipt(all, treatment);
      error.receiptTaxHash = hash;
      throw error;
    }
  }

  // On-screen notification (bottom centre). Click to dismiss; fades after 6 seconds.
  function toast(msg, ok = true) {
    const t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:100000;' +
      'background:' + (ok ? '#2e9e5b' : '#c0392b') + ';color:#fff;padding:14px 22px;border-radius:8px;' +
      'font:600 15px Segoe UI,Arial;box-shadow:0 6px 20px rgba(0,0,0,.25);cursor:pointer;transition:opacity .4s;max-width:80vw';
    t.onclick = () => t.remove();
    document.body.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 400); }, 6000);
  }

// Declarative table templates: supplier ABN, column geometry and headings only.
// No executable expressions, sample descriptions, quantities or prices are saved.
const round=n=>Math.round((n+Number.EPSILON)*100)/100;
const equal=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<.005;
const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
const norm=s=>clean(s).toLowerCase();
const number=s=>/^\$?\s*-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(clean(s))?Number(clean(s).replace(/[$,\s]/g,'')):NaN;
const right=i=>i.x+i.w;
function checkItems(all){
 if(!Array.isArray(all)||!all.length||all.length>12000)throw Error('Saved layouts need 1–12000 text fragments');
 if(all.some(i=>/(?:\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥)/i.test(i.s||'')))throw Error('Foreign currency requires manual review');
 if(new Set(all.map(i=>i.page)).size!==1)throw Error('Learning currently supports one-page tables');
 return all.map(i=>{
  if(typeof i.s!=='string'||!i.s.trim()||i.s.length>1000||!Number.isInteger(i.page)||i.page<1||!['x','y','w'].every(k=>Number.isFinite(i[k])&&i[k]>=0&&i[k]<=5000))throw Error('Invalid layout text geometry');
  return {page:i.page,x:i.x,y:i.y,w:i.w,s:i.s};
 });
}
function rowsOf(all){const rows=[];for(const i of [...all].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=rows.find(r=>Math.abs(r.y-i.y)<3);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});}for(const r of rows)r.t.sort((a,b)=>a.x-b.x);return rows;}
function abn(all){
 const text=rowsOf(all).map(r=>r.t.map(i=>i.s).join(' ')).join('\n');
 const found=[...text.matchAll(/\bA\.?B\.?N\.?\s*:?\s*((?:\d[ \t]*){11})(?!\d)/gi)].map(m=>m[1].replace(/\s/g,''));
 const unique=[...new Set(found)];if(unique.length!==1)throw Error('A unique printed supplier ABN is needed to learn this layout');return unique[0];
}
function footers(all,amountRight){
 const kinds={subtotal:[],gst:[],total:[]};
 for(const row of rowsOf(all)){
  const nums=row.t.filter(i=>Number.isFinite(number(i.s)));
  if(nums.length!==1||Math.abs(right(nums[0])-amountRight)>14)continue;
  const label=norm(row.t.filter(i=>i!==nums[0]&&i.s!=='$').map(i=>i.s).join(' '));
  if(/\b(sub\s*total|sale amount|total exclusive|total ex(?:cluding)?\.? gst)\b/.test(label))kinds.subtotal.push({y:row.y,value:number(nums[0].s)});
  else if(/^(?:total\s+)?gst(?:\s*\(?10(?:\.0+)?%\)?)?$/.test(label))kinds.gst.push({y:row.y,value:number(nums[0].s)});
  else if(/^(?:invoice\s+)?total(?:\s+(?:inclusive|inc\.? gst|amount(?: payable)?))?$/.test(label))kinds.total.push({y:row.y,value:number(nums[0].s)});
 }
 if(Object.values(kinds).some(a=>a.length!==1))throw Error('Unique printed subtotal, GST and total are required for a learned table');
 const f=Object.fromEntries(Object.entries(kinds).map(([k,v])=>[k,v[0]]));
 if(!equal(round(f.subtotal.value+f.gst.value),f.total.value))throw Error('Printed layout totals do not reconcile');return f;
}
function validateTemplate(t){
 const keys=['version','name','abn','basis','taxRate','measure','columns','descriptionLeft','descriptionRight','headers','unit'];
 if(!t||Object.keys(t).some(k=>!keys.includes(k))||t.version!==1||typeof t.name!=='string'||!t.name.trim()||t.name.length>80||/[<>\x00-\x1f]/.test(t.name)||!/^\d{11}$/.test(t.abn)||!['net','gross'].includes(t.basis)||![0,.1].includes(t.taxRate)||typeof t.measure!=='string'||t.measure.length>80||/[<>\x00-\x1f]/.test(t.measure))throw Error('Invalid declarative template');
 if(!t.columns||Object.keys(t.columns).sort().join(',')!=='amount,price,quantity'||!Object.values(t.columns).every(n=>Number.isFinite(n)&&n>=0&&n<=5000)||!(t.columns.quantity+15<t.columns.price&&t.columns.price+15<t.columns.amount))throw Error('Invalid template columns');
 if(![t.descriptionLeft,t.descriptionRight].every(n=>Number.isFinite(n)&&n>=0&&n<=5000)||!(t.descriptionLeft<t.descriptionRight&&t.descriptionRight<t.columns.price))throw Error('Invalid description bounds');
 if(!t.unit||Object.keys(t.unit).sort().join(',')!=='text,x'||typeof t.unit.text!=='string'||!/^[a-z²/ ]{1,30}$/.test(t.unit.text)||!Number.isFinite(t.unit.x)||t.unit.x<t.columns.price||t.unit.x>t.columns.amount)throw Error('Invalid printed unit rule');
 if(!Array.isArray(t.headers)||t.headers.length!==4||new Set(t.headers.map(h=>h.role)).size!==4||!t.headers.every(h=>Object.keys(h).sort().join(',')==='role,text,w,x'&&['quantity','description','price','amount'].includes(h.role)&&typeof h.text==='string'&&/^[a-z ]{2,30}$/.test(h.text)&&[h.x,h.w].every(n=>Number.isFinite(n)&&n>=0&&n<=5000)))throw Error('Invalid header anchors');
 return structuredClone(t);
}
function applyTemplate(template,input){
 const t=validateTemplate(template),all=checkItems(input);
 if(abn(all)!==t.abn)throw Error('Supplier does not match');
 const matches=t.headers.map(h=>all.filter(i=>norm(i.s)===h.text&&Math.abs(i.x-h.x)<10&&Math.abs(i.w-h.w)<20));
 if(matches.some(a=>a.length!==1))throw Error('Table headings changed or are ambiguous');
 const header=matches.map(a=>a[0]);if(Math.max(...header.map(i=>i.y))-Math.min(...header.map(i=>i.y))>25)throw Error('Header geometry changed');
 const f=footers(all,t.columns.amount),top=Math.min(...header.map(i=>i.y))-3,bottom=Math.max(f.subtotal.y,f.gst.y,f.total.y)+3;
 if(top<=bottom)throw Error('Charge band is invalid');
 const rows=rowsOf(all).filter(r=>r.y<top&&r.y>bottom),anchors=[];
 for(const row of rows){
  const nums=row.t.filter(i=>Number.isFinite(number(i.s)));
  const pick=key=>nums.filter(i=>Math.abs(right(i)-t.columns[key])<6);
  const q=pick('quantity'),p=pick('price'),a=pick('amount');
  if(!q.length&&!p.length&&!a.length)continue;
  if(q.length!==1||p.length!==1||a.length!==1||new Set([q[0],p[0],a[0]]).size!==3)throw Error('An incomplete or ambiguous charge requires manual review');
  const quantity=number(q[0].s),price=number(p[0].s),amount=number(a[0].s);
  if(quantity<=0||quantity>1e6||price<0||price>1e8||amount<0||amount>1e8||!equal(round(quantity*price),amount))throw Error('Learned quantity times rate does not match printed line amount');
  const units=row.t.filter(i=>norm(i.s)===t.unit.text&&Math.abs(i.x-t.unit.x)<10);
  if(units.length!==1)throw Error('The printed unit changed or is missing; review the PDF and use an updated parser');
  anchors.push({y:row.y,quantity,price,amount,tokens:[q[0],p[0],a[0]]});
 }
 if(!anchors.length||anchors.length>200)throw Error('No supported charge rows');
 const lines=anchors.map((a,n)=>{
  const low=Math.max(bottom,anchors[n+1]?.y+3||bottom,a.y-60);
  const tokens=all.filter(i=>i.y<=a.y+3&&i.y>low&&i.x>=t.descriptionLeft&&i.x<t.descriptionRight&&!a.tokens.includes(i));
  const description=rowsOf(tokens).map(r=>r.t.map(i=>i.s).join(' ')).join(' ').trim();
  if(!description||/[<>\x00-\x1f]/.test(description))throw Error('Learned description is incomplete');
  const amount=t.basis==='gross'&&t.taxRate===.1?round(a.amount/1.1):a.amount;
  const gstAmount=t.taxRate===.1?round(amount*.1):0;
  return {description,quantity:a.quantity,unitCost:t.basis==='net'?a.price:amount/a.quantity,amount,measure:t.measure,gstAmount,grossAmount:round(amount+gstAmount),tax:t.taxRate===.1?'GST Applied':'No GST Applied',check:'check',learnedLayout:true};
 });
 const sum=k=>round(lines.reduce((n,i)=>n+i[k],0));
 if(!equal(sum('amount'),f.subtotal.value)||!equal(sum('gstAmount'),f.gst.value)||!equal(sum('grossAmount'),f.total.value))throw Error('Learned charges do not reconcile to printed net, GST and total');
 return lines;
}
function readSupplierAbn(input){return abn(checkItems(input));}

  // ---------- PARSING (pasted text) ----------
  function parseLines(lines) {
    const items = [];
    let started = false;
    for (const raw of lines) {
      const line = raw.replace(/\u00a0/g, ' ').trim();
      if (!line) continue;

      if (line.includes('\t')) {   // Excel paste
        const c = line.split('\t').map((x) => x.trim());
        const idx = c.map((x, i) => (isNum(x) ? i : -1)).filter((i) => i >= 0);
        if (idx.length >= 2 && !CFG.skipLine.test(c[0])) {
          const desc = c.filter((x, i) => !idx.includes(i) && !isUom(x)).join(' ');
          items.push(mk(desc, num(c[idx[0]]), num(c[idx[1]]), c.find(isUom) || ''));
          started = true;
        }
        continue;
      }

      const tok = line.split(/\s+/);
      const nums = [];
      let uom = '';
      while (tok.length && (isNum(tok[tok.length - 1]) || (nums.length && !uom && isUom(tok[tok.length - 1])))) {
        const t = tok.pop();
        if (isNum(t)) nums.unshift(num(t)); else uom = t;
        if (nums.length >= 4) break;
      }
      const desc = tok.join(' ');

      if (CFG.skipLine.test(line) && nums.length <= 2) continue;
      if (/^(ph|phone|tel|fax|mob(ile)?|abn|acn|bsb|acc(ount)?|a\/c)\b[\s.:#]*/i.test(desc) ||
        /^(telephone|facsimile)\s*:/i.test(desc) || /:$/.test(desc)) continue;

      if (nums.length >= 3) {
        let [q, u, t] = nums.slice(-3);
        if (!near(q * u, t)) [q, u, t] = nums.slice(0, 3);
        if (!near(q * u, t)) {
          const [a, b, c] = nums.slice(-3);
          if (near(a * b, c)) { q = b; u = a; t = c; }
        }
        const it = mk(desc, q, u, uom);
        it.amount = t;
        it.check = near(q * u, t) ? 'ok' : 'check';
        items.push(it); started = true;
      } else if (nums.length === 2 && desc && isNum(tok[0]) && near(num(tok[0]) * nums[0], nums[1])) {
        // "Qty  Code/Description  UnitRate  Amount" (Knotwood quote style)
        const it = mk(tok.slice(1).join(' '), num(tok[0]), nums[0], uom);
        it.amount = nums[1];
        items.push(it); started = true;
      } else if (nums.length === 2 && desc) {
        const [a, b] = nums;
        const it = a === b ? mk(desc, 1, a, uom) : mk(desc, a, b, uom);
        it.check = 'check';
        items.push(it); started = true;
      } else if (started && !nums.length && items.length && !CFG.skipLine.test(line)) {
        items[items.length - 1].description += ' ' + line;
      }
    }
    return items.filter((i) => i.description && !isNaN(i.quantity) && !isNaN(i.unitCost));
  }

  // ---------- PARSING (PDF) ----------
  let ocrLoader = null;
  const OCR_CDN = 'https://cdn.jsdelivr.net/npm/';
  function loadOcr() {
    if (window.Tesseract && typeof window.Tesseract.createWorker === 'function') return Promise.resolve(window.Tesseract);
    if (ocrLoader) return ocrLoader;
    let timer;
    // Use the package's ESM build so a page's AMD/RequireJS loader cannot
    // capture its UMD export and leave window.Tesseract undefined.
    ocrLoader = Promise.race([
      import(OCR_CDN + 'tesseract.js@5.1.1/dist/tesseract.esm.min.js'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('OCR reader download timed out')), 30000); }),
    ]).then((module) => {
      const engine = typeof module.createWorker === 'function' ? module : module.default;
      if (!engine || typeof engine.createWorker !== 'function') throw new Error('OCR reader loaded without createWorker');
      return engine;
    }).catch((error) => {
      ocrLoader = null;
      throw new Error('Could not initialise the OCR reader. Check whether Nexvia or the browser blocks the OCR module download, then retry. ' + error.message);
    }).finally(() => clearTimeout(timer));
    return ocrLoader;
  }

  function needsOcr(items) {
    const useful = items.filter((i) => !/^page\s+\d+(\s+of\s+\d+)?$/i.test(i.s));
    const smallTable = useful.some((i) => /^(qty|quantity|description|product description)$/i.test(i.s)) &&
      useful.some((i) => /^(amount|total)$/i.test(i.s)) && useful.some((i) => isNum(i.s));
    return !smallTable && useful.map((i) => i.s).join('').replace(/\s/g, '').length < 40;
  }

  function ocrWordsToItems(data, page, scale, height) {
    const out = [];
    for (const line of data.lines || []) {
      for (const word of line.words || []) {
        const s = word.text.trim();
        if (s) out.push({ page, x: word.bbox.x0 / scale, y: height - line.bbox.y1 / scale,
          w: (word.bbox.x1 - word.bbox.x0) / scale, s });
      }
    }
    return out;
  }

  async function ocrPdfPages(pdf, pages) {
    let worker;
    try {
      log('Scanned PDF detected. Reading it with OCR in this browser; the PDF is not uploaded.');
      const engine = await loadOcr();
      if (!engine || typeof engine.createWorker !== 'function') throw new Error('OCR reader is unavailable. Refresh Nexvia and retry.');
      worker = await engine.createWorker('eng', 1, {
        workerPath: OCR_CDN + 'tesseract.js@5.1.1/dist/worker.min.js',
        corePath: OCR_CDN + 'tesseract.js-core@5.1.1',
        langPath: OCR_CDN + '@tesseract.js-data/eng@1.0.0/4.0.0',
      });
      // Sparse-text mode preserves isolated prices inside large invoice boxes.
      await worker.setParameters({ tessedit_pageseg_mode: '11' });
      const out = [];
      for (const p of pages) {
        log(`OCR: reading page ${p} of ${pdf.numPages}...`);
        const page = await pdf.getPage(p);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(3, Math.sqrt(8000000 / (base.width * base.height)));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        try {
          canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
          await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
          const { data } = await worker.recognize(canvas);
          out.push(...await refineSupplierOcr(worker, canvas, data, p, scale, base.height));
        } finally { canvas.width = 0; canvas.height = 0; }
      }
      if (!out.length) throw new Error('OCR found no readable text in the scanned pages. Try a clearer PDF or paste its item lines.');
      return out;
    } catch (e) {
      throw new Error('Scanned PDF OCR could not finish. Clear the PDF and paste the item lines, or retry. ' + e.message);
    } finally { if (worker) await worker.terminate(); }
  }

  // A page without native text may still contain scanned charges. Skip OCR only
  // when its complete display list proves it has no invoice content.
  function verifiedBlankPdfOperators(list, view, ops, rotation = 0) {
    if (!ops || !list || !Array.isArray(list.fnArray) || !Array.isArray(list.argsArray) ||
        list.fnArray.length !== list.argsArray.length || !Array.isArray(view) || view.length !== 4 ||
        !view.every(Number.isFinite) || rotation % 360 !== 0) return false;
    const [left, bottom, right, top] = view;
    if (!(right > left && top > bottom)) return false;
    let state = { matrix:[1,0,0,1,0,0], fill:[0,0,0] }, path = null, footerCount = 0, backgroundCount = 0;
    const stack = [], finite = values => values.every(value => Number.isFinite(value) && Math.abs(value) < 1e9);
    const rgb = values => values && values.length === 3 && Array.from(values).every(value => Number.isFinite(value) && value >= 0 && value <= 255);
    const same = (a,b) => Math.abs(a-b) < 0.01;
    for (let i = 0; i < list.fnArray.length; i++) {
      const fn = list.fnArray[i], args = list.argsArray[i];
      if (fn === ops.save) {
        if (path || stack.length >= 32) return false;
        stack.push({ matrix:state.matrix.slice(), fill:state.fill.slice() });
      } else if (fn === ops.restore) {
        if (path || !stack.length) return false;
        state = stack.pop();
      } else if (fn === ops.transform) {
        if (path || !args || args.length !== 6 || !finite(Array.from(args))) return false;
        const [a,b,c,d,e,f] = state.matrix, [g,h,j,k,l,m] = args;
        state.matrix = [a*g+c*h,b*g+d*h,a*j+c*k,b*j+d*k,a*l+c*m+e,b*l+d*m+f];
        if (!finite(state.matrix)) return false;
      } else if (fn === ops.setFillRGBColor || fn === ops.setStrokeRGBColor) {
        if (!rgb(args)) return false;
        if (fn === ops.setFillRGBColor) state.fill = Array.from(args);
      } else if (fn === ops.setGState) {
        if (!args || args.length !== 1 || !Array.isArray(args[0])) return false;
        for (const entry of args[0]) {
          if (!Array.isArray(entry) || entry.length !== 2 ||
              !(['ca','CA'].includes(entry[0]) && entry[1] === 1 || entry[0] === 'BM' && entry[1] === 'source-over')) return false;
        }
      } else if (fn === ops.constructPath) {
        if (path || !args || args.length !== 3 || !args[0] || args[0].length !== 1 ||
            args[0][0] !== ops.rectangle || !args[1] || args[1].length !== 4 || !finite(Array.from(args[1]))) return false;
        const [a,b,c,d,e,f] = state.matrix, [x,y,width,height] = args[1];
        if (Math.abs(b) > 1e-8 || Math.abs(c) > 1e-8 || !a || !d || !width || !height) return false;
        const xs = [a*x+e,a*(x+width)+e], ys = [d*y+f,d*(y+height)+f];
        path = { left:Math.min(...xs), right:Math.max(...xs), bottom:Math.min(...ys), top:Math.max(...ys) };
        if (!finite(Object.values(path))) return false;
      } else if (fn === ops.fill) {
        if (!path) return false;
        const fullWidth = path.left <= left+0.01 && path.right >= right-0.01 && path.left >= left-1 && path.right <= right+1;
        const footer = fullWidth && path.bottom >= bottom-1 && path.bottom <= bottom+0.25 && path.top > bottom && path.top <= bottom+6;
        const background = state.fill.every(value => value === 255) && fullWidth && same(path.bottom,bottom) && same(path.top,top);
        if (footer) { if (++footerCount > 1) return false; }
        else if (background) { if (++backgroundCount > 1) return false; }
        else return false;
        path = null;
      } else {
        // Text, images, strokes, annotations, clipping and unrecognised content
        // remain subject to OCR, even if their rendered marks are very small.
        return false;
      }
    }
    return !path && stack.length === 0;
  }

  async function isVerifiedBlankPdfPage(page, pdfjsLib) {
    try {
      if (!page || typeof page.getOperatorList !== 'function' || typeof page.getAnnotations !== 'function') return false;
      const annotations = await page.getAnnotations({ intent:'display' });
      if (!Array.isArray(annotations) || annotations.length) return false;
      return verifiedBlankPdfOperators(await page.getOperatorList(), page.view, pdfjsLib?.OPS, page.rotate || 0);
    } catch (_) { return false; }
  }

  async function pdfToItems(file) {
    const pdfjsLib = await loadPdfJs();
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const out = [], scanned = [];
    try {
      for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p), tc = await page.getTextContent(), native = [];
        tc.items.forEach((it) => {
          const t = it.str.trim();
          if (t) native.push({ page:p, x:it.transform[4], y:it.transform[5], w:it.width || 0, s:t });
        });
        out.push(...native);
        if (needsOcr(native)) {
          if (!native.length && await isVerifiedBlankPdfPage(page, pdfjsLib)) log('Skipped verified blank PDF page '+p+'.');
          else scanned.push(p);
        }
      }
      if (scanned.length) {
        const read = await ocrPdfPages(pdf, scanned);
        const kept = out.filter((i) => !scanned.includes(i.page));
        kept.push(...read);
        kept.ocr = true;
        return kept;
      }
      if (!out.length) throw new Error('This PDF contains only verified blank pages. Choose a PDF with invoice content.');
      return out;
    } finally { if (pdf.destroy) await pdf.destroy(); }
  }

  // Nut & Bolt Factory prints zero-valued NOTE rows inside its product table.
  // These remain document annotations, never billable PO lines or tax instructions.
  // This ruled scan loses the Qty column in sparse OCR. A second OCR pass
  // supplies printed table cells; header/footer text stays from the first pass.
  function liftingLayout(all) {
    const rows=rowsOf(all), text=r=>r.t.map(i=>i.s).join(' ').replace(/\s+/g,' ').trim();
    if(!rows.some(r=>/All About Lifting\s*&\s*Safety Pty Ltd/i.test(text(r))))return null;
    const fail=why=>{throw Error('Could not read the All About Lifting invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    if(new Set(all.map(i=>i.page)).size!==1)fail('multi-page invoices need review');
    const header=one(rows.filter(r=>/\bSALESPERSON\b/i.test(text(r))&&/\bYOUR ORDER NO\.?\b/i.test(text(r))&&/\bDATE\b/i.test(text(r))&&/\bTERMS\b/i.test(text(r))),'order headings');
    const salesperson=one(header.t.filter(i=>/^SALESPERSON$/i.test(i.s)),'salesperson heading');
    const terms=one(header.t.filter(i=>/^TERMS$/i.test(i.s)),'terms heading');
    const scale=(terms.x-salesperson.x)/431;
    if(!(scale>.5&&scale<2))fail('table scale is unsupported');
    const footer=one(rows.filter(r=>/^SALE\s*AMT\s+\$?[\d,.]+$/i.test(text({...r,t:r.t.filter(i=>i.x>salesperson.x+300*scale)}))),'sale amount');
    const left=salesperson.x-31*scale;
    // Known supplier grid: Qty / Part # / Description / Price / Extended / Tax.
    // Boundaries follow its four order-heading cells, not OCR guesses at numbers.
    const bounds=[left,left+55*scale,left+132*scale,left+327*scale,left+399*scale,left+484*scale,left+535*scale];
    return {rows,text,one,fail,scale,bounds,header,footer,top:header.y-40*scale,bottom:footer.y+8*scale};
  }

  async function refineSupplierOcr(worker, canvas, data, page, scale, height) {
    const first=ocrWordsToItems(data,page,scale,height);
    const proforma=await refineCsrGyprockProformaOcr(worker,canvas,first,page,scale,height);
    if(proforma)return proforma;
    const estimate=await refineMulticamEstimateOcr(worker,canvas,first,page,scale,height);
    if(estimate)return estimate;
    const layout=liftingLayout(first);
    if(!layout)return first;
    log('OCR: retrying the All About Lifting item table to read its printed quantities.');
    let second;
    try {
      await worker.setParameters({tessedit_pageseg_mode:'6'});
      const result=await worker.recognize(canvas);
      second=ocrWordsToItems(result.data,page,scale,height);
    } finally { await worker.setParameters({tessedit_pageseg_mode:'11'}); }
    const inside=i=>i.x>=layout.bounds[0]-3*layout.scale&&i.x<layout.bounds[6]+3*layout.scale&&i.y<layout.top&&i.y>layout.bottom;
    const table=second.filter(inside);
    if(!table.length)layout.fail('the second OCR pass did not read the item table');
    return first.filter(i=>!inside(i)).concat(table);
  }

  function parseAlspecQuote(all) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Aluminium Specialties Group Pty Ltd$/i.test(clean(i.s))||/^www\.alspec\.com\.au$/i.test(clean(i.s))||/^A\.?B\.?N\.?\s*63001252259$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Alspec quote: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),right=i=>i.x+i.w;
    const money=(i,label)=>{if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a nonnegative printed cent amount');const value=num(i.s);if(!Number.isFinite(value)||value>1e8)fail(label+' is outside the supported range');return value;};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page quote is supported');
    if(all.some(i=>/\b(?:USD|CNY|RMB|NZD|EUR|GBP|CAD|JPY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('the printed currency needs manual review');
    find(/^Aluminium Specialties Group Pty Ltd$/i,'supplier name');find(/^www\.alspec\.com\.au$/i,'supplier website');find(/^Customer Quote$/i,'customer quote title');
    const abn=find(/^A\.?B\.?N\.?\b/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='63001252259')fail('supplier ABN changed');
    const beside=(head,re,label)=>one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3&&i.x<head.x+200&&re.test(clean(i.s))),label);
    const quoteHead=find(/^Quote No:$/i,'quote number label'),dateHead=find(/^Date:$/i,'quote date label'),pageHead=find(/^Page:$/i,'page label');
    const reference=clean(beside(quoteHead,/^SQ\d+-\d+$/i,'quote number').s),date=clean(beside(dateHead,/^\d{1,2}\/\d{1,2}\/\d{4}$/,'quote date').s);
    if(clean(beside(pageHead,/^\d+ of \d+$/i,'page number').s)!=='1 of 1')fail('page counts are incomplete or inconsistent');
    const [day,month,year]=date.split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()+1!==month||calendar.getUTCDate()!==day)fail('quote date is invalid');
    const codeHead=find(/^Item Code$/i,'item code heading'),footer=find(/^Please note:$/i,'footer note heading');
    const heading=(re,label)=>one(all.filter(i=>Math.abs(i.y-codeHead.y)<2&&re.test(clean(i.s))),label);
    const h={code:codeHead,description:heading(/^Description$/i,'description heading'),quantity:heading(/^Quantity$/i,'quantity heading'),unit:heading(/^Unit$/i,'measure heading'),price:one(all.filter(i=>/^price$/i.test(clean(i.s))&&Math.abs(i.y-codeHead.y)<10),'unit price heading'),amount:heading(/^Amount$/i,'amount heading')};
    const priceTop=one(all.filter(i=>/^Unit$/i.test(clean(i.s))&&Math.abs(i.x-h.price.x)<12&&i.y>h.price.y&&i.y-h.price.y<18),'unit price top heading');
    if(!(h.code.x<h.description.x&&h.description.x<h.quantity.x&&h.quantity.x<h.unit.x&&h.unit.x<h.price.x&&h.price.x<h.amount.x)||!(quoteHead.y>dateHead.y&&dateHead.y>pageHead.y&&pageHead.y>priceTop.y))fail('quote fields or table columns changed');
    const tableTop=Math.min(codeHead.y,h.price.y,priceTop.y)-3;
    const labels=['Sub total','Charges','GST','Amount due'],summaryHeads=labels.map(label=>one(all.filter(i=>i.y<tableTop&&clean(i.s).toLowerCase()===label.toLowerCase()),label+' heading'));
    if(summaryHeads.some((v,n,a)=>n&&v.y>=a[n-1].y))fail('financial summary order changed');
    const note=find(/^Quotation notes$/i,'quotation notes heading'),tableBottom=Math.max(note.y,summaryHeads[0].y)+3;
    if(!(tableTop>tableBottom&&summaryHeads[3].y>footer.y+3))fail('product, financial and footer bands overlap');
    const used=new Set(),body=all.filter(i=>i.y<tableTop&&i.y>tableBottom),descLeft=(right(codeHead)+h.description.x)/2,quantityLeft=h.quantity.x-12;
    const anchors=body.filter(i=>i.x<descLeft&&/^[A-Z0-9][A-Z0-9.-]+$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[];
    if(!anchors.length)fail('no complete product rows found');
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+2:tableBottom,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower);
      const numeric=(key,label)=>{const value=one(block.filter(i=>Math.abs(right(i)-right(h[key]))<2),label);used.add(value);return value;};
      const q=numeric('quantity','length quantity'),p=numeric('price','unit price'),a=numeric('amount','line amount');
      if(Math.max(q.y,p.y,a.y)-Math.min(q.y,p.y,a.y)>2||Math.abs(q.y-anchor.y)>2)fail('numeric product cells are not aligned');
      if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(q.s)))fail('length quantity is unreadable');
      const quantity=num(q.s),unitCost=money(p,'unit price'),amount=money(a,'line amount');
      const unit=one(block.filter(i=>i!==q&&i!==p&&i!==a&&i.x>right(h.quantity)+3&&i.x<h.price.x-10),'printed measure');used.add(unit);
      if(clean(unit.s)!=='Length')fail('the printed billing unit is not Length');
      if(!Number.isInteger(quantity)||quantity<=0||quantity>1e6||unitCost<=0||!cents(r2(quantity*unitCost),amount))fail('length quantity times unit price does not match the line amount');
      const detail=block.filter(i=>i.x>=descLeft&&right(i)<quantityLeft).sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(detail.map(i=>i.s).join(' '));
      if(!description||!detail.some(i=>Math.abs(i.y-anchor.y)<2))fail('a product description is missing');
      if(detail.some(i=>/\$|\b\d[\d,]*\.\d+\b|\b(?:charges?|discount|surcharge|freight|subtotal|total)\b/i.test(i.s)))fail('the product description contains an unsupported price or charge');
      detail.forEach(i=>used.add(i));used.add(anchor);
      const gstAmount=r2(amount*.1);
      out.push({...mk(clean(anchor.s)+' '+description,quantity,unitCost,'Length'),amount,gstAmount,grossAmount:r2(amount+gstAmount),gstCalculated:true,tax:'GST Applied',supplierRef:reference,documentMetadata:{supplier:'Aluminium Specialties Group Pty Ltd',supplierAbn:'63001252259',quoteNumber:reference,documentType:'Quotation',date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned product cell needs review');
    const totals={};
    for(let n=0;n<labels.length;n++){
      const head=summaryHeads[n],value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&Math.abs(right(i)-right(h.amount))<2),labels[n]+' value');
      totals[labels[n]]=money(value,labels[n]);used.add(head);used.add(value);
    }
    used.add(note);const punctuation=all.filter(i=>Math.abs(i.y-note.y)<2&&i.x>=right(note)-1&&i.x<right(note)+10);
    if(punctuation.length!==1||clean(punctuation[0].s)!==':')fail('quotation notes need manual review');punctuation.forEach(i=>used.add(i));
    if(all.some(i=>i.y<tableTop&&i.y>footer.y+3&&!used.has(i)))fail('an unparsed product, note or summary field needs review');
    for(const i of all.filter(i=>i.y<=footer.y+3))if(isNum(i.s)||/\$|\b\d[\d,]*\.\d+\b/.test(i.s))fail('an unassigned footer amount needs review');
    if(all.some(i=>i.y>=tableTop&&/\$|\b\d[\d,]*\.\d{2,}\b/.test(i.s)))fail('an unassigned header amount needs review');
    const net=r2(out.reduce((s,i)=>s+i.amount,0)),gst=r2(out.reduce((s,i)=>s+i.gstAmount,0)),total=r2(out.reduce((s,i)=>s+i.grossAmount,0));
    if(totals.Charges!==0)fail('nonzero additional charges need review');
    if(!cents(net,totals['Sub total'])||!cents(gst,totals.GST)||!cents(total,totals['Amount due'])||!cents(r2(net+totals.GST),totals['Amount due']))fail('product charges, GST or amount due do not reconcile to printed totals');
    // This quote prints a document GST total. It is also the sole product's
    // explicit GST evidence when there is exactly one billed product.
    if(out.length===1){out[0].gstAmount=totals.GST;out[0].grossAmount=totals['Amount due'];out[0].gstCalculated=false;}
    log('Read Alspec: '+out.length+' length-priced product line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Full finish descriptions and printed quote revision retained; zero charges and unpriced freight excluded.');
    return out;
  }

  function parseAfsQuote(all) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Aluminium Facade Systems Pty Ltd$/i.test(clean(i.s))||/^aluminiumfacadesystems\.com\.au$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Aluminium Facade Systems quote: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
    const right=i=>i.x+i.w;
    const money=(i,label)=>{if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a nonnegative printed cent amount');const value=num(i.s);if(value>1e8)fail(label+' exceeds the supported amount');return value;};
    if(all.some(i=>/\b(?:USD|CNY|RMB|NZD|EUR|GBP|CAD|JPY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('the printed currency needs manual review');
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    if(!pages.length||pages.length>20||pages.some((page,n)=>page!==n+1))fail('page sequence is incomplete');
    const out=[],subtotals=[],financial={};let identity,firstColumns;
    for(const page of pages){
      const input=all.filter(i=>i.page===page),used=new Set();
      find(input,/^Aluminium Facade Systems Pty Ltd$/i,'supplier name');find(input,/^aluminiumfacadesystems\.com\.au$/i,'supplier website');find(input,/^Customer Quote$/i,'customer quote title');
      const abn=find(input,/^A\.?B\.?N\.?\b/i,'supplier ABN');if(abn.s.replace(/\D/g,'')!=='52641120658')fail('supplier ABN changed');
      const beside=(head,re,label)=>one(input.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3&&i.x<head.x+200&&re.test(clean(i.s))),label).s;
      const quoteHead=find(input,/^Quote No:$/i,'quote number label'),dateHead=find(input,/^Date:$/i,'quote date label'),pageHead=find(input,/^Page:$/i,'page label');
      const reference=clean(beside(quoteHead,/^SQ\d+-\d+$/i,'quote number')),date=clean(beside(dateHead,/^\d{1,2}\/\d{1,2}\/\d{4}$/,'quote date'));
      const pagination=clean(beside(pageHead,/^\d+ of \d+$/i,'page number')).match(/^(\d+) of (\d+)$/i);
      if(+pagination[1]!==page||+pagination[2]!==pages.length)fail('page counts are incomplete or inconsistent');
      const [day,month,year]=date.split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
      if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('quote date is invalid');
      const current={reference,date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')};
      if(identity&&(current.reference!==identity.reference||current.date!==identity.date))fail('quote identity differs between pages');identity=current;
      const codeHead=find(input,/^Item Code$/i,'item code heading'),footer=find(input,/^Please note:$/i,'footer note heading');
      const heading=(re,label)=>one(input.filter(i=>Math.abs(i.y-codeHead.y)<2&&re.test(clean(i.s))),label);
      const h={code:codeHead,description:heading(/^Description$/i,'description heading'),quantity:heading(/^Quantity$/i,'quantity heading'),unit:heading(/^Unit$/i,'measure heading'),price:one(input.filter(i=>/^price$/i.test(clean(i.s))&&Math.abs(i.y-codeHead.y)<10),'unit price heading'),amount:heading(/^Amount$/i,'amount heading')};
      const priceTop=one(input.filter(i=>/^Unit$/i.test(clean(i.s))&&Math.abs(i.x-h.price.x)<12&&i.y>h.price.y&&i.y-h.price.y<18),'unit price top heading');
      if(!(h.code.x<h.description.x&&h.description.x<h.quantity.x&&h.quantity.x<h.unit.x&&h.unit.x<h.price.x&&h.price.x<h.amount.x))fail('table columns changed');
      if(firstColumns&&Object.keys(h).some(key=>Math.abs(h[key].x-firstColumns[key].x)>2||Math.abs(h[key].w-firstColumns[key].w)>2))fail('continuation table columns changed');firstColumns=firstColumns||h;
      const tableTop=Math.min(codeHead.y,h.price.y,priceTop.y)-3;
      const summaryLabels=input.filter(i=>i.y<tableTop&&/^(?:Sub total|Charges|GST|Amount due|Quotation notes)$/i.test(clean(i.s)));
      const tableBottom=summaryLabels.length?Math.max(...summaryLabels.map(i=>i.y))+3:footer.y+3;
      if(tableBottom>=tableTop||footer.y>=tableBottom)fail('product and footer bands overlap');
      const body=input.filter(i=>i.y<tableTop&&i.y>tableBottom);
      const quantityLeft=h.quantity.x-12,descLeft=(right(codeHead)+h.description.x)/2;
      const anchors=body.filter(i=>i.x<descLeft&&/^[A-Z][A-Z0-9-]+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y);
      for(let n=0;n<anchors.length;n++){
        const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+2:tableBottom,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower);
        const numeric=(key,label)=>{const value=one(block.filter(i=>Math.abs(right(i)-right(h[key]))<2),label);used.add(value);return value;};
        const q=numeric('quantity','sheet quantity'),p=numeric('price','unit price'),a=numeric('amount','line amount');
        if(Math.max(q.y,p.y,a.y)-Math.min(q.y,p.y,a.y)>2)fail('numeric product cells are not aligned');
        if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(q.s)))fail('sheet quantity is unreadable');
        const quantity=num(q.s),unitCost=money(p,'unit price'),amount=money(a,'line amount');
        const unit=one(block.filter(i=>i!==q&&i!==p&&i!==a&&i.x>right(h.quantity)+3&&i.x<h.price.x-10),'printed measure');used.add(unit);
        if(clean(unit.s)!=='Sheet')fail('the printed billing unit is not Sheet');
        if(quantity<=0||quantity>1e6||!Number.isInteger(quantity)||!cents(r2(quantity*unitCost),amount))fail('sheet quantity times unit price does not match the line amount');
        const detail=block.filter(i=>i.x>=descLeft&&right(i)<quantityLeft).sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(detail.map(i=>i.s).join(' '));
        if(!description||!detail.some(i=>Math.abs(i.y-anchor.y)<2))fail('a product description is missing');
        detail.forEach(i=>used.add(i));used.add(anchor);
        const gstAmount=r2(amount*.1);
        out.push({...mk(clean(anchor.s)+' '+description,quantity,unitCost,'Sheet'),amount,gstAmount,grossAmount:r2(amount+gstAmount),gstCalculated:true,tax:'GST Applied',supplierRef:reference,documentMetadata:{supplier:'Aluminium Facade Systems Pty Ltd',supplierAbn:'52641120658',quoteNumber:reference,documentType:'Quotation',date:current.date}});
      }
      if(body.some(i=>!used.has(i)))fail('an unassigned product cell needs review');
      for(const key of ['Sub total','Charges','GST','Amount due']){
        const labels=summaryLabels.filter(i=>clean(i.s).toLowerCase()===key.toLowerCase());
        if(labels.length>1)fail('a financial summary heading is duplicated');
        if(!labels.length)continue;
        const head=labels[0],value=one(input.filter(i=>Math.abs(i.y-head.y)<2&&Math.abs(right(i)-right(h.amount))<2),key+' value');
        const amount=money(value,key);used.add(head);used.add(value);
        if(key==='Sub total')subtotals.push(amount);
        else {if(page!==pages[pages.length-1]||financial[key]!==undefined)fail('financial totals are not unique on the final page');financial[key]=amount;}
      }
      const noteHeads=summaryLabels.filter(i=>/^Quotation notes$/i.test(clean(i.s)));
      if(noteHeads.length>1)fail('quotation notes are duplicated');
      for(const head of noteHeads){
        used.add(head);const punctuation=input.filter(i=>Math.abs(i.y-head.y)<2&&i.x>=right(head)-1&&i.x<right(head)+10);
        if(punctuation.some(i=>clean(i.s)!==':'))fail('quotation notes need manual review');punctuation.forEach(i=>used.add(i));
      }
      const belowHeader=input.filter(i=>i.y<tableTop&&i.y>footer.y+3);
      if(belowHeader.some(i=>!used.has(i)))fail('the page has an unparsed product, note or summary field');
      for(const i of input.filter(i=>i.y<=footer.y+3))if(isNum(i.s)||/\$|\b\d[\d,]*\.\d{2,}\b/.test(i.s))fail('an unassigned footer amount needs review');
    }
    const net=r2(out.reduce((s,i)=>s+i.amount,0)),gst=r2(out.reduce((s,i)=>s+i.gstAmount,0)),total=r2(out.reduce((s,i)=>s+i.grossAmount,0));
    if(!out.length||!subtotals.length||subtotals.some(value=>!cents(value,net)))fail('product charges do not match the printed subtotal');
    if(!['Charges','GST','Amount due'].every(key=>financial[key]!==undefined))fail('the final financial summary is incomplete');
    if(financial.Charges!==0)fail('nonzero additional charges need review');
    if(!cents(gst,financial.GST)||!cents(total,financial['Amount due'])||!cents(r2(net+financial.GST),financial['Amount due']))fail('line GST and amount due do not reconcile to printed totals');
    log('Read Aluminium Facade Systems: '+out.length+' sheet-priced product line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Full wrapped panel specifications retained; zero charges and freight terms excluded.');
    return out;
  }

  function parseJaspaQuote(all) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Jaspa Engineering Pty Ltd T\/A$/i.test(clean(i.s))||/^Brisbane Metal Form$/i.test(clean(i.s))||/^www\.jaspaengineering\.com\.au$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Jaspa / Brisbane Metal Form quote: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
    const money=(i,label)=>{if(!/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a nonnegative printed cent amount');const v=num(i.s);if(v>1e8)fail(label+' exceeds the supported amount');return v;};
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    if(!pages.length||pages.length>20||pages.some((p,n)=>p!==n+1))fail('page sequence is incomplete');
    const first=all.filter(i=>i.page===1);
    find(first,/^Jaspa Engineering Pty Ltd T\/A$/i,'supplier name');find(first,/^Brisbane Metal Form$/i,'trading name');
    const abn=find(first,/^ABN\b/i,'supplier ABN');if(abn.s.replace(/\D/g,'')!=='62121994581')fail('supplier ABN changed');
    const quoteHead=find(first,/^QUOTE #$/i,'quote number heading'),dateHead=find(first,/^Quote Date$/i,'quote date heading');
    const beside=(items,head,re,label)=>one(items.filter(i=>Math.abs(i.y-head.y)<4&&i.x>head.x+head.w&&re.test(clean(i.s))),label);
    const reference=clean(beside(first,quoteHead,/^\d+$/,'quote number').s),date=clean(beside(first,dateHead,/^\d{2}-\d{2}-\d{4}$/,'quote date').s);
    const [day,month,year]=date.split('-').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('quote date is invalid');
    const definitions={reference:/^Ref No$/i,description:/^Part Description$/i,material:/^Material$/i,thickness:/^Thick$/i,grade:/^Grade$/i,finish:/^Finish$/i,provided:/^Material By$/i,quantity:/^Qty$/i,price:/^Price$/i,amount:/^Total$/i};
    const fields=Object.keys(definitions),out=[];let printedTotal,firstColumns;
    for(const page of pages){
      const input=all.filter(i=>i.page===page),used=new Set();
      find(input,/^www\.jaspaengineering\.com\.au$/i,'page supplier website');
      const pageHead=find(input,/^Page$/i,'page footer');
      const pageTokens=input.filter(i=>Math.abs(i.y-pageHead.y)<2&&i.x>=pageHead.x&&i.x<pageHead.x+65).sort((a,b)=>a.x-b.x);
      const pagination=pageTokens.map(i=>clean(i.s)).join(' ').match(/^Page (\d+) of (\d+)$/i);
      if(!pagination||+pagination[1]!==page||+pagination[2]!==pages.length)fail('pages are missing, duplicated or misnumbered');
      pageTokens.forEach(i=>used.add(i));
      if(page>1){
        const repeated=input.filter(i=>/^QUOTE #$/i.test(clean(i.s)));
        if(repeated.length>1||repeated.length&&clean(beside(input,repeated[0],/^\d+$/,'continuation quote number').s)!==reference)fail('continuation quote number disagrees');
      }
      const refHead=find(input,definitions.reference,'reference column');
      const h=Object.fromEntries(Object.entries(definitions).map(([key,re])=>[key,one(input.filter(i=>Math.abs(i.y-refHead.y)<2&&re.test(clean(i.s))),key+' column')]));
      if(Object.values(h).some((i,n,a)=>n&&i.x<=a[n-1].x))fail('table column order changed');
      if(firstColumns&&fields.some(key=>Math.abs(h[key].x-firstColumns[key].x)>2||Math.abs(h[key].w-firstColumns[key].w)>2))fail('continuation table columns changed');
      firstColumns=firstColumns||h;
      const notes=find(input,/^Notes:$/i,'notes heading'),totalHead=find(input,/^TOTAL PRICE:$/i,'quoted total heading'),exclusion=find(input,/^prices do not include GST$/i,'GST exclusion statement');
      const totalCell=one(input.filter(i=>Math.abs(i.y-totalHead.y)<2&&i.x>totalHead.x+totalHead.w),'quoted total');
      const pageTotal=money(totalCell,'quoted total');used.add(totalCell);
      if(printedTotal!==undefined&&!cents(pageTotal,printedTotal))fail('repeated whole-quote totals disagree');printedTotal=pageTotal;
      if(!(refHead.y>notes.y&&Math.abs(notes.y-totalHead.y)<5&&totalHead.y>exclusion.y&&exclusion.y>pageHead.y))fail('table or quoted totals positions changed');
      const limits=fields.slice(1).map((key,n)=>(h[fields[n]].x+h[fields[n]].w+h[key].x)/2);
      const column=i=>{let n=0;while(n<limits.length&&i.x>=limits[n])n++;return fields[n];};
      const body=input.filter(i=>i.y<refHead.y-3&&i.y>notes.y+3);
      const anchors=body.filter(i=>column(i)==='reference'&&/^\d+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y);
      if(!anchors.length)fail('a product page contains no complete reference rows');
      for(let n=0;n<anchors.length;n++){
        const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+3:notes.y+3;
        const block=body.filter(i=>i.y<anchor.y+3&&i.y>lower);
        const cell=(key,label)=>{const found=one(block.filter(i=>column(i)===key),label);used.add(found);return found;};
        const code=clean(cell('reference','part reference').s),q=cell('quantity','quantity'),p=cell('price','unit price'),a=cell('amount','line total');
        if(Math.max(q.y,p.y,a.y)-Math.min(q.y,p.y,a.y)>3)fail('item quantity, price and amount are not aligned');
        if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/.test(clean(q.s)))fail('an item quantity is unreadable');
        const quantity=num(q.s),unitCost=money(p,'unit price'),amount=money(a,'line amount');
        if(quantity<=0||quantity>1e6||!cents(r2(quantity*unitCost),amount))fail('quantity times unit price does not match the printed amount');
        const descriptionCells=block.filter(i=>column(i)==='description').sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(descriptionCells.map(i=>i.s).join(' '));
        if(!description)fail('a part description is missing');descriptionCells.forEach(i=>used.add(i));
        const material=clean(cell('material','material').s),thickness=clean(cell('thickness','thickness').s),grade=clean(cell('grade','grade').s),finish=clean(cell('finish','finish').s),provided=clean(cell('provided','material provider').s);
        const detail=code+' '+description+' [Material: '+material+'; thickness: '+thickness+'; grade: '+grade+'; finish: '+finish+'; quoted material by: '+provided+']';
        const gstAmount=r2(amount*.1);
        out.push({...mk(detail,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),gstCalculated:true,tax:'GST Applied',supplierRef:reference,documentMetadata:{supplier:'Jaspa Engineering Pty Ltd t/as Brisbane Metal Form',supplierAbn:'62121994581',quoteNumber:reference,documentType:'Quotation',date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')}});
      }
      if(body.some(i=>!used.has(i)))fail('an unassigned product field needs review');
      if(input.some(i=>i.y<refHead.y-3&&!used.has(i)&&(isNum(i.s)||/\$/.test(i.s))))fail('an unassigned financial amount needs review');
    }
    const net=r2(out.reduce((s,i)=>s+i.amount,0)),gst=r2(out.reduce((s,i)=>s+i.gstAmount,0)),total=r2(out.reduce((s,i)=>s+i.grossAmount,0));
    if(!out.length||printedTotal<=0||!cents(net,printedTotal))fail('product charges do not reconcile to the quoted total');
    log('Read Jaspa / Brisbane Metal Form: '+out.length+' fabrication line(s) across '+pages.length+' page(s); quoted $'+net.toFixed(2)+' ex GST. Calculated GST $'+gst.toFixed(2)+'; PO total $'+total.toFixed(2)+'. Repeated whole-quote totals counted once; GST calculated from the stated GST-exclusive prices.');
    return out;
  }

  function parseKnotwoodInvoice(all) {
    const clean=s=>String(s).replace(/[\u200B-\u200D\uFEFF]/g,'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Knotwood Pty Ltd$/i.test(clean(i.s))||/^accounts@knotwood\.com\.au$/i.test(clean(i.s))||/^BANK DETAILS: Name: Knotwood Pty Ltd,/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Knotwood invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
    const right=i=>i.x+i.w;
    const moneyPattern=/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
    const money=(i,label)=>{if(!moneyPattern.test(clean(i.s)))fail(label+' must be a nonnegative printed amount with two decimals');const value=num(i.s);if(!Number.isFinite(value)||value>1e8)fail(label+' is outside the supported range');used.add(i);return value;};
    const financial=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b/.test(clean(s));
    const claim=s=>financial(s)||/\b(?:fees?|charges?|prices?|costs?|freight|handling|surcharge|discount|GST|tax|credits?)(?=\b|\d)\D{0,30}\d/i.test(clean(s));
    const detailMoney=s=>/[$€£¥]/.test(s)||/\b(?:fees?|charges?|prices?|costs?|freight|handling|surcharge|discount|GST|tax|credits?)(?=\b|\d)\D{0,30}\d/i.test(clean(s))||financial(clean(s).replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m)\s*\(\d+\.\d+\)/gi,'').replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m|grams?|gms|kg|Ah|Lt)\b/gi,''));
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    if(pages.length!==2||pages[0]!==1||pages[1]!==2)fail('a complete two-page invoice is required');
    const first=all.filter(i=>i.page===1),last=all.filter(i=>i.page===2),used=new Set();
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const supplier=find(first,/^Knotwood Pty Ltd$/i,'supplier name');
    find(first,/^Tax Invoice$/i,'tax invoice title');
    const abnHead=one(first.filter(i=>/^ABN:$/i.test(clean(i.s))&&i.x>supplier.x-20),'supplier ABN heading');
    const abn=one(first.filter(i=>Math.abs(i.y-abnHead.y)<2&&i.x>right(abnHead)&&/^[\d ]+$/.test(clean(i.s))),'supplier ABN');
    if(clean(abn.s).replace(/\s/g,'')!=='26137836858')fail('supplier ABN changed');
    const invoiceHead=find(first,/^Invoice number$/i,'invoice number heading'),dateHead=find(first,/^Issue date$/i,'issue date heading'),dueHead=find(first.filter(i=>Math.abs(i.y-invoiceHead.y)<2),/^Amount due$/i,'header amount due heading');
    const below=(head,re,label)=>one(first.filter(i=>i.y<head.y-3&&i.y>head.y-30&&Math.abs(i.x-head.x)<3&&re.test(clean(i.s))),label);
    const reference=clean(below(invoiceHead,/^\d+-\d+-\d+$/,'invoice number').s);
    const date=clean(below(dateHead,/^\d{1,2} [A-Za-z]{3} \d{4}$/,'issue date').s),match=date.match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/),monthNames=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const day=+match[1],month=monthNames.indexOf(match[2].toLowerCase()),year=+match[3],calendar=new Date(Date.UTC(year,month,day));
    if(month<0||calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month||calendar.getUTCDate()!==day)fail('issue date is invalid');
    const dueDateHead=find(first,/^Due date$/i,'due date heading'),dueText=clean(below(dueDateHead,/^\d{1,2} [A-Za-z]{3} \d{4}$/,'due date').s),dueMatch=dueText.match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/),dueMonth=monthNames.indexOf(dueMatch[2].toLowerCase()),dueCalendar=new Date(Date.UTC(+dueMatch[3],dueMonth,+dueMatch[1]));
    if(dueMonth<0||dueCalendar.getUTCFullYear()!==+dueMatch[3]||dueCalendar.getUTCMonth()!==dueMonth||dueCalendar.getUTCDate()!==+dueMatch[1]||dueCalendar<calendar)fail('due date is invalid');const dueDate=dueMatch[3]+'-'+String(dueMonth+1).padStart(2,'0')+'-'+dueMatch[1].padStart(2,'0');
    const headerDue=money(below(dueHead,/^\$?[\d,.]+$/,'header amount due'),'header amount due');
    const itemHead=find(first,/^Item$/i,'item heading');
    const heading=(re,label)=>one(first.filter(i=>Math.abs(i.y-itemHead.y)<2&&re.test(clean(i.s))),label);
    const h={description:heading(/^Description$/i,'description heading'),quantity:heading(/^Quantity$/i,'quantity heading'),price:heading(/^Price$/i,'price heading'),tax:heading(/^Tax$/i,'tax heading'),amount:heading(/^Amount$/i,'amount heading')};
    if(Object.values(h).some((i,n,a)=>n&&i.x<=a[n-1].x)||itemHead.x>=h.description.x)fail('table columns changed');
    // Some invoices fit all charges and totals on page one, leaving only
    // bank/legal text on page two. Others put the summary on page two.
    const totalHeads={net:find(all,/^Subtotal$/i,'subtotal heading'),gst:find(all,/^Total GST 10%$/i,'GST total heading'),total:find(all,/^Total$/i,'invoice total heading'),due:find(all.filter(i=>i.page!==1||i.y<itemHead.y-2),/^Amount due$/i,'amount due heading')},totals={};
    const summaryPage=totalHeads.net.page;
    if(Object.values(totalHeads).some((i,n,a)=>i.page!==summaryPage||n&&i.y>=a[n-1].y)||summaryPage===1&&totalHeads.net.y>=itemHead.y-3)fail('financial summary is split, duplicated or out of order');
    const notes=first.filter(i=>i.y<itemHead.y&&(/^(?:\*\*\s*Discount Applied\s*\*\*|Delivery Address:)/i.test(clean(i.s))));
    const summaryTop=summaryPage===1?totalHeads.net.y+3:0;
    const bottom=Math.max(summaryTop,notes.length?Math.max(...notes.map(i=>i.y))+2:0);
    const body=first.filter(i=>i.y<itemHead.y-2&&i.y>bottom);
    // The price/quantity row identifies a billed product. A wrapped alias can
    // itself start with K, so only its nearest code heading above a financial
    // centre starts a new block; a code below that centre remains descriptive.
    const candidates=body.filter(i=>Math.abs(i.x-h.description.x)<2&&/^K[A-Z0-9]+(?:-[A-Z0-9]+)*\s+/i.test(clean(i.s)));
    const financialCells=body.filter(i=>['quantity','price','tax','amount'].some(key=>Math.abs(right(i)-right(h[key]))<2)),selected=new Set();
    for(const cell of financialCells){const choices=candidates.filter(i=>i.y>=cell.y-2&&i.y-cell.y<=25).sort((a,b)=>Math.abs(a.y-cell.y)-Math.abs(b.y-cell.y));if(!choices.length)fail('an unassigned product cell has no code heading');selected.add(choices[0]);}
    const starts=[...selected].sort((a,b)=>b.y-a.y);
    if(!starts.length)fail('no product description blocks found');
    const out=[];
    for(let n=0;n<starts.length;n++){
      const lower=n+1<starts.length?starts[n+1].y+2:bottom;
      const block=body.filter(i=>i.y<starts[n].y+2&&i.y>lower);
      const cell=(key,label)=>{const found=one(block.filter(i=>Math.abs(right(i)-right(h[key]))<2),label);used.add(found);return found;};
      const q=cell('quantity','quantity'),p=cell('price','unit price'),t=cell('tax','item tax rate'),a=cell('amount','line amount');
      if(Math.max(q.y,p.y,t.y,a.y)-Math.min(q.y,p.y,t.y,a.y)>2)fail('numeric item cells are not aligned');
      if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/.test(clean(q.s)))fail('quantity is unreadable');
      if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/.test(clean(p.s)))fail('unit price has unsupported precision');
      const quantity=num(q.s),unitCost=num(p.s),amount=money(a,'line amount');
      if(quantity<=0||quantity>1e6||unitCost>1e8||amount>1e8||!cents(r2(quantity*unitCost),amount))fail('quantity times unit price does not match the printed line amount');
      if(clean(t.s)!=='10%')fail('item tax rate is missing or unsupported');
      const detail=block.filter(i=>i.x>=h.description.x-2&&right(i)<h.quantity.x-4).sort((a,b)=>b.y-a.y||a.x-b.x);
      const description=clean(detail.map(i=>i.s).join(' '));
      if(!detail.includes(starts[n])||!description||detail.some((i,k)=>detailMoney(i.s)||detail.slice(0,k).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5)))fail('a product description is incomplete, duplicated or contains an unsupported amount');
      detail.forEach(i=>used.add(i));
      const gstAmount=r2(amount*.1);
      out.push({...mk(description,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',supplierRef:reference,documentMetadata:{supplier:'Knotwood Pty Ltd',supplierAbn:'26137836858',invoiceNumber:reference,date:year+'-'+String(month+1).padStart(2,'0')+'-'+String(day).padStart(2,'0'),dueDate}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned product cell needs review');
    const documentNotes=input=>{
      let discount=false,address=false,complete=false;const addressText=[],seen=[];
      for(const i of [...input].sort((a,b)=>b.y-a.y||a.x-b.x)){
        const text=clean(i.s);if(Math.abs(i.x-h.description.x)>2||seen.some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5))fail('a monetary or misplaced document note needs review');seen.push(i);
        if(/^\*\*\s*Discount Applied\s*\*\*/i.test(text)){if(!/^\*\*\s*Discount Applied\s*\*\*$/i.test(text)||discount)fail('an unrecognised document note needs review');discount=true;used.add(i);continue;}
        if(claim(text))fail('a monetary or misplaced document note needs review');
        if(/^Delivery Address:/i.test(text)&&!address){address=true;addressText.push(text);}
        else if(address&&!complete)addressText.push(text);
        else if(address&&complete&&/^AUSTRALIA$/i.test(text)&&!/AUSTRALIA$/i.test(addressText.join(' ')))addressText.push(text);
        else fail('an unrecognised document note needs review');
        complete=/^Delivery Address:\s*Pick\s*Up(?:,\s*-\s*-\s*-)?$/i.test(addressText.join(' '))||/\b(?:QLD|NSW|VIC|SA|WA|TAS|ACT|NT) \d{4}(?: AUSTRALIA)?$/i.test(addressText.join(' '));used.add(i);
      }
      if(address&&!complete)fail('delivery address note is incomplete');
    };
    if(notes.length)documentNotes(first.filter(i=>i.y<itemHead.y-2&&i.y<=bottom&&i.y>summaryTop));
    // Page two has no repeated invoice identity. It may hold the matching
    // summary and unpriced notes, or only the supplier's bank/legal text.
    const bank=find(last,/^BANK DETAILS: Name: Knotwood Pty Ltd,/i,'continuation bank heading');
    const repeat=last.filter(i=>/^Item$/i.test(clean(i.s)));
    if(repeat.length){
      const header=one(repeat,'continuation item heading'),band=last.filter(i=>Math.abs(i.y-header.y)<2);if(summaryPage!==2||header.y<=totalHeads.net.y+3||Math.abs(header.x-itemHead.x)>2)fail('the continuation contains an unparsed table or financial value');used.add(header);
      for(const[key,re]of Object.entries({description:/^Description$/i,quantity:/^Quantity$/i,price:/^Price$/i,tax:/^Tax$/i,amount:/^Amount$/i})){const head=one(band.filter(i=>re.test(clean(i.s))),'continuation '+key+' heading');if(Math.abs(head.x-h[key].x)>2||Math.abs(right(head)-right(h[key]))>2)fail('continuation table columns changed');used.add(head);}
      documentNotes(last.filter(i=>i.y<header.y-2&&i.y>totalHeads.net.y+2));
    }
    if(summaryPage===2&&Object.values(totalHeads).some(i=>i.y<=bank.y))fail('continuation financial layout changed');
    for(const [key,head] of Object.entries(totalHeads)){
      const value=one(all.filter(i=>i.page===head.page&&Math.abs(i.y-head.y)<2&&Math.abs(right(i)-right(h.amount))<3),key+' total');
      totals[key]=money(value,key+' total');used.add(head);used.add(value);
    }
    for(const i of last.filter(i=>i.y>bank.y+2&&!used.has(i)))if(!/^View and pay online$/i.test(clean(i.s)))fail('the continuation contains an unparsed table or financial value');
    for(const i of last.filter(i=>i.y<=bank.y+2))if(claim(i.s)||isNum(i.s))fail('an unassigned continuation amount needs review');
    const net=r2(out.reduce((s,i)=>s+i.amount,0)),gst=r2(out.reduce((s,i)=>s+i.gstAmount,0)),total=r2(out.reduce((s,i)=>s+i.grossAmount,0));
    if(!cents(net,totals.net)||!cents(gst,totals.gst)||!cents(total,totals.total)||!cents(r2(totals.net+totals.gst),totals.total)||!cents(headerDue,totals.due)||totals.due>totals.total)fail('product charges, line GST or amount due do not reconcile to printed totals');
    if(all.some(i=>!used.has(i)&&claim(i.s)))fail('an unassigned header or source amount needs review');
    log('Read Knotwood: '+out.length+' product line(s) across two pages; $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Four-decimal prices and wrapped descriptions retained; unpriced discount and delivery notes excluded.');
    return out;
  }


  function parseBakerPackagingInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Baker Packaging Services Pty Ltd$/i.test(clean(i.s))||/^accounts@bakerpackaging\.com\.au$/i.test(clean(i.s))||/^ABN\s+37\s*103\s*240\s*884$/i.test(clean(i.s))))return null;
    if(!all.some(i=>/^Tax Invoice$/i.test(clean(i.s)))&&all.some(i=>/^(?:Sales\s+(?:Quote|Quotation)|Quotation)$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Baker Packaging invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const used=new Set(),right=i=>i.x+i.w;
    const find=(items,re,label)=>{const item=one(items.filter(i=>re.test(clean(i.s))),label);used.add(item);return item;};
    const financial=s=>/[$€£¥]|\d[\d,]*\.\d+/.test(clean(s))||/\b(?:fees?|charges?|prices?|costs?|freight|handling|surcharge|discount|GST|tax|credits?)(?=\b|\d)\D{0,24}\d/i.test(clean(s));
    const descriptionMoney=s=>{const text=clean(s);if(/[$€£¥]|\b(?:fees?|charges?|prices?|costs?|freight|handling|surcharge|discount|GST|tax|credits?)(?=\b|\d)\D{0,24}\d/i.test(text))return true;return /\d[\d,]*\.\d+/.test(text.replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m|lt|litres?|liters?|ml|kg|gms?|grams?|l)\b/gi,''));};
    const money=(i,label,price=false)=>{if(!(price?/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/:/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/).test(clean(i.s)))fail(label+' must be a nonnegative printed amount with supported precision');const n=num(i.s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(i);return n;};
    const count=(i,label)=>{if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/.test(clean(i.s)))fail(label+' is unreadable');const n=num(i.s);if(!Number.isFinite(n)||n>1e6)fail(label+' is outside the supported range');used.add(i);return n;};
    const stamp=s=>{const m=clean(s).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(!m)fail('invoice date is unreadable');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()+1!==+m[2]||d.getUTCDate()!==+m[1])fail('invoice date is invalid');return m[3]+'-'+m[2]+'-'+m[1];};
    if(!all.length||all.some(i=>i.page!==1||![i.x,i.y,i.w].every(Number.isFinite)))fail('a complete single-page invoice with positioned text is required');
    if(new Set(all.map(i=>JSON.stringify([i.page,i.x,i.y,i.w,clean(i.s)]))).size!==all.length)fail('a source fragment is duplicated');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const supplier=find(all,/^Baker Packaging Services Pty Ltd$/i,'supplier name'),abn=find(all,/^ABN\s+[\d ]+$/i,'supplier ABN');
    if(clean(abn.s).replace(/\D/g,'')!=='37103240884'||supplier.y<=abn.y)fail('supplier ABN or identity positions changed');
    find(all,/^accounts@bakerpackaging\.com\.au$/i,'supplier email');find(all,/^PH:\s*\+?[\d ()-]{6,}$/i,'supplier phone');
    const title=find(all,/^Tax Invoice$/i,'tax invoice title');
    const number=one(all.filter(i=>i.y<title.y-3&&i.y>title.y-25&&i.x>title.x-3&&right(i)<right(title)+3&&/^\d+$/.test(clean(i.s))),'invoice number');used.add(number);const reference=clean(number.s);
    const field=(re,label)=>{const head=find(all,re,label+' heading'),value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3),label);used.add(value);return{head,value};};
    const dateField=field(/^Date:$/i,'invoice date'),customer=field(/^Customer Code:$/i,'customer code'),order=field(/^Your Order No:$/i,'source order number'),date=stamp(dateField.value.s);
    if(!(title.y>number.y&&number.y>dateField.head.y&&dateField.head.y>customer.head.y&&customer.head.y>order.head.y)||!/^\S{1,50}$/.test(clean(customer.value.s))||!/^[-A-Za-z0-9/. ]{1,80}$/.test(clean(order.value.s)))fail('invoice identity fields changed or are unreadable');
    const page=find(all,/^Page \d+ of \d+$/i,'page count');if(clean(page.s)!=='Page 1 of 1')fail('the declared invoice page is incomplete');find(all,/^docver:\d+:\d+$/i,'document version');
    const codeHead=find(all,/^Stock Code$/i,'stock code heading'),band=all.filter(i=>Math.abs(i.y-codeHead.y)<2),heading=(re,label)=>find(band,re,label);
    const h={code:codeHead,description:heading(/^Description$/i,'description heading'),ordered:find(all,/^Ordered$/i,'ordered quantity heading'),supplied:find(all,/^Supplied$/i,'supplied quantity heading'),back:find(all,/^Back Order$/i,'backorder quantity heading'),unit:heading(/^Unit$/i,'unit heading'),price:heading(/^Price$/i,'price heading'),tax:heading(/^Tax%$/i,'tax percentage heading'),amount:heading(/^Total Ex GST$/i,'extended ex-GST heading')};
    const keys=Object.keys(h);if(keys.some((key,n)=>n&&h[key].x<=h[keys[n-1]].x)||['ordered','supplied','back'].some(key=>Math.abs(h[key].y-codeHead.y)>4))fail('the product columns changed order or alignment');
    for(const key of ['ordered','supplied','back']){const top=one(all.filter(i=>Math.abs(right(i)-right(h[key]))<2&&i.y>h[key].y+7&&i.y<h[key].y+12&&(key==='back'?/^Quantity on$/i:/^Quantity$/i).test(clean(i.s))),key+' stacked quantity heading');used.add(top);}
    const sold=find(all,/^Sold To:$/i,'billing address heading'),deliver=find(all,/^Deliver To:$/i,'delivery address heading');
    if(Math.abs(sold.y-deliver.y)>2||sold.x>=deliver.x||sold.y<=codeHead.y+15||abn.y<=sold.y)fail('address sections changed');
    for(const i of all.filter(i=>i.y<sold.y-3&&i.y>codeHead.y+12)){if(financial(i.s))fail('an unsupported amount appears in the delivery or billing address');used.add(i);}
    const summaryHeads={net:find(all,/^Ex Tax:$/i,'ex-tax summary'),gst:find(all,/^Tax:$/i,'tax summary'),total:find(all,/^Total Value:$/i,'total value summary')},totals={};
    if(Object.values(summaryHeads).some((i,n,a)=>i.y>=codeHead.y-3||i.x<=h.unit.x||n&&i.y>=a[n-1].y))fail('financial summary order changed');
    for(const [key,head]of Object.entries(summaryHeads)){const value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3&&Math.abs(right(i)-right(h.amount))<3),key+' summary amount');totals[key]=money(value,key+' summary amount');}
    if(totals.net<=0||!cents(r2(totals.net+totals.gst),totals.total))fail('printed financial totals do not reconcile');
    const body=all.filter(i=>i.y<Math.min(h.ordered.y,h.supplied.y,h.back.y)-3&&i.y>summaryHeads.net.y+3),numeric=['ordered','supplied','back','price','tax','amount'];
    const column=i=>{if(i.x<h.description.x-3)return 'code';if(right(i)<h.ordered.x-4)return 'description';if(i.x>(right(h.back)+h.unit.x)/2&&right(i)<(right(h.unit)+h.price.x)/2)return 'unit';const match=numeric.filter(key=>Math.abs(right(i)-right(h[key]))<2);if(match.length!==1)fail('an item cell is outside its printed column');return match[0];};
    const anchors=body.filter(i=>column(i)==='amount').sort((a,b)=>b.y-a.y),out=[],codes=new Set();let skipped=0;
    if(!anchors.length)fail('no complete billed product rows found');
    const measures={EA:'EA',EACH:'EA',PC:'EA',PCS:'EA',NO:'EA',NR:'EA',ITEM:'EA',M:'M',LM:'M','L/M':'M',M2:'M2','M²':'M2',SQM:'M2',KG:'KG',HR:'HR',HRS:'HR',BOX:'BOX',PK:'PK',PACK:'PK',ROLL:'ROLL',SET:'SET',LOT:'LOT',SHT:'SHT',SHEET:'SHT',LEN:'EA',LENGTH:'EA',LENGTHS:'EA'};
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+2:summaryHeads.net.y+3,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower),row=block.filter(i=>Math.abs(i.y-anchor.y)<2);
      const cell=(key,optional=false)=>{const list=row.filter(i=>column(i)===key);if(optional&&!list.length)return null;const item=one(list,'item '+key);used.add(item);return item;};
      const code=clean(cell('code').s);if(!/^[A-Z0-9][A-Z0-9._/-]*$/i.test(code)||codes.has(code.toUpperCase()))fail('stock code is invalid or duplicated');codes.add(code.toUpperCase());
      const ordered=count(cell('ordered'),'ordered quantity'),quantity=count(cell('supplied'),'supplied quantity'),backorder=count(cell('back'),'backorder quantity');
      if(ordered<=0||Math.abs(ordered-quantity-backorder)>1e-6)fail('ordered, supplied and backorder quantities do not reconcile');
      const unit=cell('unit',true),sourceUnit=unit?clean(unit.s).toUpperCase():'',measure=sourceUnit?measures[sourceUnit]:'EA';if(!measure)fail('the printed unit is unsupported');
      const unitCost=money(cell('price'),'unit price',true),tax=cell('tax'),amount=money(cell('amount'),'extended amount');
      if(!/^\d+(?:\.0{1,4})?%?$/.test(clean(tax.s)))fail('the printed tax percentage is unreadable');const taxRate=num(clean(tax.s).replace(/%$/,''));if(![0,10].includes(taxRate))fail('the printed tax percentage is unsupported');
      if(!cents(r2(quantity*unitCost),amount))fail('supplied quantity times unit price does not match the extended amount');
      const detail=block.filter(i=>column(i)==='description').sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(detail.map(i=>i.s).join(' '));
      if(!description||!row.some(i=>column(i)==='description')||detail.some(i=>descriptionMoney(i.s)))fail('a product description is missing or contains an unsupported monetary claim');detail.forEach(i=>used.add(i));
      if(!quantity||!amount){skipped++;continue;}
      const gstAmount=r2(amount*taxRate/100);out.push({...mk(code+' '+description,quantity,unitCost,measure),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:taxRate?'GST Applied':'No GST Applied',gstCalculated:true,supplierRef:reference,documentMetadata:{supplier:'Baker Packaging Services Pty Ltd',supplierAbn:'37103240884',invoiceNumber:reference,date,sourcePurchaseOrderNumber:clean(order.value.s),sourceCustomerCode:clean(customer.value.s),orderedQuantity:ordered,backorderQuantity:backorder,sourceUnit}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned product cell needs review');
    const payment=find(all,/^Payment by EFT:$/i,'payment instructions heading');find(all,/^BSB:\s*\d{3}-\d{3}$/i,'payment BSB');find(all,/^Account:\s*[\d ]+$/i,'payment account');if(payment.y>=summaryHeads.net.y+3||payment.x>=summaryHeads.net.x)fail('payment instructions overlap the goods or summary');
    if(all.some(i=>!used.has(i)&&(isNum(i.s)||financial(i.s))))fail('an unassigned source amount, rate or quantity needs review');
    const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));if(!out.length||!cents(sum('amount'),totals.net)||!cents(sum('gstAmount'),totals.gst)||!cents(sum('grossAmount'),totals.total))fail('product amounts, line tax or total do not match the printed summary');
    log('Read Baker Packaging: '+out.length+' supplied product line(s); $'+totals.net.toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.total.toFixed(2)+'. Supplied quantities and stock descriptions retained; '+skipped+' uncharged/backordered line(s) excluded.');return out;
  }

  function parseBakersCoQuote(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    const branded=all.some(i=>/\bBakers\s*&\s*Co\b/i.test(clean(i.s))||/^admin@bakersco\.com\.au$/i.test(clean(i.s))||/^www\.bakersco\.com\.au$/i.test(clean(i.s)));
    if(!branded){
      // The scope page uses an image logo. An extracted copy of that page
      // must not fall through to generic reading without the quote's context.
      const scopeForm=all.some(i=>/^Price\s+\d+:\s*Exterior Preparation And Painting As Per Extent Of Works:$/i.test(clean(i.s)))&&all.some(i=>/^Plus Cost Of(?: GST)?$/i.test(clean(i.s)))&&all.some(i=>/^Exclusions To Quote:$/i.test(clean(i.s)));
      if(scopeForm&&new Set(all.map(i=>i.page)).size<7)throw Error('Could not read the Bakers & Co quotation: the priced scope is missing its full quotation and supplier details. Read all seven pages before adding lines.');
      return null;
    }
    const fail=why=>{throw Error('Could not read the Bakers & Co quotation: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},right=i=>i.x+i.w;
    const find=(a,re,label)=>one(a.filter(i=>re.test(clean(i.s))),label);
    const join=parts=>{let out='',last;for(const i of [...parts].sort((a,b)=>a.x-b.x)){out+=(last&&i.x-right(last)>.8?' ':'')+i.s;last=i;}return clean(out);};
    const rows=parts=>{const out=[];for(const i of [...parts].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=out.find(r=>Math.abs(r.y-i.y)<3.5);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});}out.forEach(r=>r.s=join(r.t));return out;};
    const financial=s=>{const t=clean(s);if(/[$€£¥]|\b(?:fees?|charges?|costs?|freight|handling|surcharge|discount|GST|tax|totals?|amount|balance)\s*(?::|=|of|is)?\s*[+-]?\d/i.test(t))return true;return /\b\d[\d,]*\.\d{2,}\b|^\.\d{2}$/.test(t.replace(/^\d+(?:\.\d+)?\.\s*/,'').replace(/\bclause\s+\d+(?:\.\d+)*\b/gi,'').replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m|ft)\b/gi,''));};
    if(!all.length||all.some(i=>!Number.isInteger(i.page)||![i.x,i.y,i.w].every(Number.isFinite)))fail('positioned source text is required');
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);if(pages.length!==7||pages.some((p,n)=>p!==n+1))fail('all seven quotation and supporting pages are required');
    if(new Set(all.map(i=>JSON.stringify([i.page,i.x,i.y,i.w,clean(i.s)]))).size!==all.length)fail('a source fragment is duplicated');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const per=pages.map(p=>all.filter(i=>i.page===p)),r=per.map(rows),allowed=new Set();
    find(per[0],/^www\.bakersco\.com\.au$/i,'supplier website');
    if(per[0].filter(i=>/^admin@bakersco\.com\.au$/i.test(clean(i.s))).length!==2)fail('supplier email is incomplete or duplicated');
    if(per[0].filter(i=>/^Bakers & Co$/i.test(clean(i.s))).length!==2)fail('supplier name is incomplete or duplicated');
    const abns=per[0].filter(i=>/^ABN:?$/i.test(clean(i.s)));if(abns.length!==2)fail('supplier ABN headings are incomplete');
    for(const head of abns){const value=one(per[0].filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)&&/^\d[\d ]*$/.test(clean(i.s))),'supplier ABN');if(clean(value.s).replace(/\D/g,'')!=='87680620919')fail('supplier ABN changed');}
    const refHead=find(per[1],/^Reference:\s*BQ/i,'quote reference heading'),refRow=one(r[1].filter(row=>row.t.includes(refHead)),'quote identity row');
    const refText=join(refRow.t.filter(i=>i.x>=refHead.x)),ref=refText.match(/^Reference:\s*(BQ\d+)$/i);if(!ref)fail('quote reference is unreadable');const reference=ref[1].toUpperCase();
    const dateText=join(refRow.t.filter(i=>i.x<refHead.x)),dm=dateText.match(/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+(\d{1,2})(?:st|nd|rd|th)?\s+of\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})$/i);
    if(!dm)fail('quote date is unreadable');const months=['january','february','march','april','may','june','july','august','september','october','november','december'],month=months.indexOf(dm[3].toLowerCase()),day=+dm[2],year=+dm[4],date=new Date(Date.UTC(year,month,day));
    if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month||date.getUTCDate()!==day||['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][date.getUTCDay()]!==dm[1].toLowerCase())fail('quote calendar date or weekday is invalid');
    const ordinal=dateText.match(/\b\d{1,2}(st|nd|rd|th)\b/i)?.[1],ending=day%100>=11&&day%100<=13?'th':({1:'st',2:'nd',3:'rd'}[day%10]||'th');if(ordinal&&ordinal.toLowerCase()!==ending)fail('the printed date ordinal disagrees with its calendar day');
    if(!r[1].some(row=>/^External Preparation and Painting$/i.test(row.s))||!r[1].some(row=>/^We would like to take this opportunity to thank you for allowing us to submit our quotation to suit$/i.test(row.s)))fail('the covering quotation letter is incomplete');
    const priceHeads=all.filter(i=>/^Price\s+\d+:/i.test(clean(i.s)));const priceHead=one(priceHeads,'priced work heading');if(priceHead.page!==3)fail('priced works must be on the quotation scope page');
    const pm=clean(priceHead.s).match(/^Price\s+(\d+):\s*(.+\bAs Per Extent Of Works:)$/i);if(!pm)fail('the priced work heading is unsupported');const priceNumber=pm[1];
    const scopeRow=one(r[2].filter(row=>new RegExp('^Price\\s+'+priceNumber+'\\s*[–—-]\\s*Extent of Works To\\s+\\S','i').test(row.s)),'extent of works heading');
    if(scopeRow.y>=priceHead.y)fail('the price and scope headings changed order');
    const moneyRows=r[2].filter(row=>row.y<priceHead.y-3&&row.y>scopeRow.y+3),netRow=one(moneyRows.filter(row=>row.t.some(i=>i.x<400&&/^\(/.test(clean(i.s)))),'written price row'),gstRow=one(moneyRows.filter(row=>/^Plus Cost Of GST\s+\$/i.test(row.s)),'GST price row'),grossRow=one(moneyRows.filter(row=>/^Total Cost of .+\(Including GST\)\s+\$/i.test(row.s)),'inclusive total row');
    if(moneyRows.length!==3||!(netRow.y>gstRow.y&&gstRow.y>grossRow.y))fail('the net, GST and total rows are incomplete or out of order');
    if(join(gstRow.t.filter(i=>i.x<400))!=='Plus Cost Of GST'||!/^Total Cost of [A-Za-z][A-Za-z &’'.,/–—-]*\(Including GST\)$/i.test(join(grossRow.t.filter(i=>i.x<400))))fail('a financial summary label contains an unsupported amount or changed wording');
    const amount=row=>{const cells=row.t.filter(i=>i.x>400).sort((a,b)=>a.x-b.x);if(cells.length!==3||clean(cells[0].s)!=='$'||! /^(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(clean(cells[1].s))||!/^\.\d{2}$/.test(clean(cells[2].s))||Math.max(...cells.map(i=>i.y))-Math.min(...cells.map(i=>i.y))>1||right(cells[0])>=cells[1].x||right(cells[1])>=cells[2].x)fail('a split currency amount is missing, misaligned or unsupported');cells.forEach(i=>allowed.add(i));const n=num(cells[1].s+cells[2].s);if(!(n>0&&n<=1e8))fail('a quotation amount is outside the supported range');return{n,end:right(cells[2])};};
    const net=amount(netRow),gst=amount(gstRow),gross=amount(grossRow);if(Math.max(net.end,gst.end,gross.end)-Math.min(net.end,gst.end,gross.end)>2||!cents(r2(net.n*.1),gst.n)||!cents(r2(net.n+gst.n),gross.n))fail('quoted price, GST and inclusive total do not reconcile');
    const words=join(netRow.t.filter(i=>i.x<400)).match(/^\((.+) Dollars\)$/i);if(!words)fail('the price written in words is unreadable');
    const units={zero:0,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19,twenty:20,thirty:30,forty:40,fifty:50,sixty:60,seventy:70,eighty:80,ninety:90};let subtotal=0,written=0;
    const tokens=words[1].toLowerCase().replace(/-/g,' ').split(/\s+/);for(const token of tokens){if(token==='and')continue;if(Object.hasOwn(units,token))subtotal+=units[token];else if(token==='hundred'){if(subtotal<1||subtotal>9)fail('the written hundreds price is unsupported');subtotal*=100;}else if(token==='thousand'||token==='million'){if(subtotal<=0)fail('the written price scale is invalid');written+=subtotal*(token==='thousand'?1000:1000000);subtotal=0;}else fail('the written price contains an unsupported word');}written+=subtotal;if(!cents(written,net.n))fail('the price written in words disagrees with the numeric quote');
    const scope=r[2].filter(row=>row.y<scopeRow.y-3),prep=one(scope.filter(row=>/^➢?\s*Preparation:/i.test(row.s)),'preparation heading'),painting=one(scope.filter(row=>/^➢?\s*Painting:/i.test(row.s)),'painting heading'),exclude=one(scope.filter(row=>/^➢?\s*Exclusions To Quote:/i.test(row.s)),'exclusions heading');
    if(!(scopeRow.y>prep.y&&prep.y>painting.y&&painting.y>exclude.y))fail('scope sections changed order');
    const paragraphs=(input,label,marker)=>{const out=[];for(const row of input){if(row.t.some(i=>marker.test(clean(i.s))))out.push('');if(!out.length)fail(label+' has an unowned continuation');const text=join(row.t.filter(i=>! /^[❖▪➢]$/.test(clean(i.s))));if(!text||financial(text))fail(label+' contains an unsupported amount');out[out.length-1]+=(out[out.length-1]?' ':'')+text;}if(!out.length||out.some(s=>!clean(s)))fail(label+' is incomplete');return out.map(clean);};
    const main=paragraphs(scope.filter(row=>row.y>prep.y+3),'work scope',/^❖$/),preparation=paragraphs(scope.filter(row=>row.y<prep.y-3&&row.y>painting.y+3),'preparation',/^▪$/),paint=paragraphs(scope.filter(row=>row.y<painting.y-3&&row.y>exclude.y+3),'painting',/^▪$/),exclusions=paragraphs(scope.filter(row=>row.y<exclude.y-3),'exclusions',/^▪$/);
    if(main.length!==1||preparation.length<1||paint.length<1||exclusions.length<1||!/^Price includes\b/i.test(main[0]))fail('the quoted work scope is incomplete');
    if(!r[3].some(row=>/^▪\s*Quote is valid for/i.test(row.s))||!r[3].some(row=>/Payment Terms:/i.test(row.s))||!r[3].some(row=>/^Bakers & Co\.$/i.test(row.s)))fail('quotation conditions or sign-off are incomplete');
    if(!r[4].some(row=>/^Work Authorisation Form$/i.test(row.s)))fail('the supporting work authorisation form is missing');
    for(const label of ['Quote Reference:','Quote Address:','Quoted Items Accepted:','Preferred Start Date:']){const row=one(r[4].filter(row=>row.s.startsWith(label)),label+' form field');const rest=row.s.slice(label.length).trim();if(!/^[_/]+$/.test(rest))fail('a supporting acceptance field is completed or malformed');}
    if(!r[4].some(row=>/^Client Name:\s+Signature:$/i.test(row.s)))fail('the unsigned client authorisation is incomplete');
    find(per[5],/^TERMS & CONDITIONS$/i,'terms and conditions heading');
    const legal=per[5].concat(per[6]),sections=legal.filter(i=>/^(?:[1-9]|1[0-7])\.$/.test(clean(i.s)));if(sections.length!==17)fail('the legal section sequence is incomplete or duplicated');for(let n=1;n<=17;n++)one(sections.filter(i=>clean(i.s)===n+'.'),'legal section '+n);
    find(per[6],/^QBCC Home Warranty Insurance$/i,'home warranty section');find(per[6],/^Miscellaneous$/i,'final terms section');find(per[6],/^17\.7\.$/,'final legal clause');find(per[6],/^any damages that may occur whilst moving items for you\.$/i,'final terms continuation');
    const legalRows=[];for(const page of [6,7])for(const rightSide of [false,true])legalRows.push(...rows(all.filter(i=>i.page===page&&(i.x>=300)===rightSide)));
    const threshold=one(r[4].filter(row=>/^If your quotation is over \$[\d,]+ \(including GST\) then, by Law, a contract must be signed\.$/i.test(row.s)),'authorisation contract threshold');
    const warranty=one(legalRows.filter(row=>/^Most residential building works completed in Queensland valued over \$[\d,]+$/i.test(row.s)),'home warranty threshold');if(num(threshold.s.match(/\$[\d,]+/)[0])!==num(warranty.s.match(/\$[\d,]+/)[0]))fail('supporting contract thresholds disagree');
    const consultation=one(legalRows.filter(row=>/^cost of \$[\d,]+(?:\.\d{2})? including GST \(in addition to the Price\), or, as a complimentary$/i.test(row.s)),'optional colour consultation term'),complimentary=one(legalRows.filter(row=>/^service if the Price is over \$[\d,]+(?:\.\d{2})? including GST\.$/i.test(row.s)),'complimentary colour consultation threshold');
    const optionalHead=one(legalRows.filter(row=>/^9\.2\. A professional colour consultation service can be provided by us for an additional$/i.test(row.s)),'optional colour consultation clause');if(!(optionalHead.y>consultation.y&&consultation.y>complimentary.y)||optionalHead.y-consultation.y>12||consultation.y-complimentary.y>12)fail('the optional colour consultation context changed');
    for(const row of [threshold,warranty,consultation,complimentary])row.t.forEach(i=>allowed.add(i));
    for(let p=0;p<7;p++){const checks=p>=5?legalRows.filter(row=>row.t[0]?.page===p+1):r[p];for(const row of checks)if(financial(row.s)&&!row.t.some(i=>allowed.has(i)))fail('an unassigned price or financial claim needs review');}
    const description='Price '+priceNumber+': '+pm[2].replace(/:\s*$/,'')+' | Scope: '+main.join(' ')+' | Preparation: '+preparation.join(' ')+' | Painting: '+paint.join(' ')+' | Exclusions: '+exclusions.join('; ');
    log('Read Bakers & Co quotation: 1 lump-sum work line; $'+net.n.toFixed(2)+' ex GST + $'+gst.n.toFixed(2)+' GST = $'+gross.n.toFixed(2)+'. Full preparation, painting and exclusions retained; supporting authorisation and conditional legal fees are not quoted charges.');
    return[{...mk(description,1,net.n,'EA'),amount:net.n,gstAmount:gst.n,grossAmount:gross.n,tax:'GST Applied',supplierRef:reference,documentMetadata:{supplier:'Bakers & Co Group of Companies Pty Ltd',supplierAbn:'87680620919',quoteNumber:reference,date:year+'-'+String(month+1).padStart(2,'0')+'-'+String(day).padStart(2,'0'),documentType:'Quotation',priceNumber},check:'check'}];
  }

  function parseAsapElectricalInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^asapelect@bigpond\.com$/i.test(clean(i.s))||/^ABN:\s*52602529353$/i.test(clean(i.s))||/^A\.S\.A\.P\.? Electrical Contracting Pty Ltd$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the ASAP Electrical invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const used=new Set(),right=i=>i.x+i.w,find=(items,re,label)=>{const i=one(items.filter(i=>re.test(clean(i.s))),label);used.add(i);return i;};
    const join=items=>{let text='',last;for(const i of [...items].sort((a,b)=>a.x-b.x)){text+=(last&&i.x-right(last)>.75?' ':'')+i.s;last=i;}return clean(text);};
    const rows=items=>{const out=[];for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=out.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});}out.forEach(row=>row.s=join(row.t));return out;};
    const moneyPattern=/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
    const amount=(s,label)=>{if(!moneyPattern.test(clean(s)))fail(label+' must be a nonnegative printed cent amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');return n;};
    const financial=s=>/[$€£¥]|\b(?:fees?|charges?|prices?|costs?|freight|handling|surcharge|discount|GST|tax|credits?)\s*(?::|=|of|is)?\s*[+-]?\d/i.test(clean(s))||/\d[\d,]*\.\d+/.test(clean(s).replace(/AS\/NZS[\d.]+/gi,'').replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m|ft|lt|litres?)\b/gi,''));
    if(!all.length||all.some(i=>i.page!==1||![i.x,i.y,i.w].every(Number.isFinite)))fail('one complete page with positioned text is required');
    if(new Set(all.map(i=>JSON.stringify([i.page,i.x,i.y,i.w,clean(i.s)]))).size!==all.length)fail('a source fragment is duplicated');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const title=find(all,/^Tax Invoice$/i,'tax invoice title'),supplier=find(all,/^A\.S\.A\.P\.$/i,'supplier name'),company=find(all,/^ELECTRICAL CONTRACTING PTY LTD\.$/i,'supplier company name'),abn=find(all,/^ABN:\s*\d{11}$/i,'supplier ABN');
    if(clean(abn.s).replace(/\D/g,'')!=='52602529353'||!(supplier.y>company.y&&company.y>title.y))fail('supplier identity or ABN changed');
    const licence=find(all,/^Lic No\.\s*\d+$/i,'contractor licence'),contractors=find(all,/^Contractors$/i,'contractor heading'),director=find(all,/^DIRECTOR$/i,'director heading');
    if(!(abn.y>contractors.y&&contractors.y>licence.y&&licence.y>director.y))fail('supplier credentials changed order');
    const phone=find(all,/^Phone:$/i,'supplier phone heading'),mobile=find(all,/^Mobile:$/i,'supplier mobile heading'),email=find(all,/^Email:$/i,'supplier email heading');
    const beside=(head,re,label,tolerance=2)=>{const i=one(all.filter(i=>Math.abs(i.y-head.y)<tolerance&&i.x>right(head)+2&&re.test(clean(i.s))),label);used.add(i);return i;};
    beside(phone,/^[+\d ()-]{6,}$/,'supplier phone');beside(mobile,/^[+\d ()-]{6,}$/,'supplier mobile',4);beside(email,/^asapelect@bigpond\.com$/i,'supplier email');
    const directorValue=one(all.filter(i=>Math.abs(i.x-director.x)<3&&i.y<director.y-3&&i.y>phone.y+3),'director name');if(financial(directorValue.s))fail('director field contains an unsupported amount');used.add(directorValue);
    const supplierAddress=all.filter(i=>i.x<title.x-10&&i.y>title.y-6&&i.y<company.y-3),supplierAddressRows=rows(supplierAddress);
    if(supplierAddressRows.length!==2||!/^P\.O\. Box \d+$/i.test(supplierAddressRows[0].s)||!/^[A-Z ]+\s(?:QLD|NSW|VIC|SA|WA|TAS|NT|ACT)\s\d{4}$/i.test(supplierAddressRows[1].s))fail('supplier postal address is incomplete');supplierAddress.forEach(i=>used.add(i));
    const invoiceHeads=all.filter(i=>/^Invoice No:$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y);if(invoiceHeads.length!==2)fail('header and remittance invoice identifiers are required');invoiceHeads.forEach(i=>used.add(i));
    const ids=invoiceHeads.map(head=>clean(beside(head,/^\d+$/,'invoice number').s)),reference=ids[0];if(ids.some(id=>id!==reference))fail('header and remittance invoice numbers disagree');
    const dateHead=find(all,/^Date:$/i,'invoice date heading'),dateValue=beside(dateHead,/^\d{1,2}\/\d{1,2}\/\d{4}$/,'invoice date'),dm=clean(dateValue.s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/),calendar=new Date(Date.UTC(+dm[3],+dm[2]-1,+dm[1]));
    if(calendar.getUTCFullYear()!==+dm[3]||calendar.getUTCMonth()+1!==+dm[2]||calendar.getUTCDate()!==+dm[1])fail('invoice date is invalid');const date=dm[3]+'-'+dm[2].padStart(2,'0')+'-'+dm[1].padStart(2,'0');
    const refHead=find(all,/^Your Ref:$/i,'customer reference heading'),termsHead=find(all,/^Terms:$/i,'payment terms heading'),terms=beside(termsHead,/^.{1,80}$/,'payment terms');if(financial(terms.s))fail('payment terms contain an unsupported charge');
    const refValues=all.filter(i=>Math.abs(i.y-refHead.y)<2&&i.x>right(refHead)+2);if(refValues.length>1||refValues.some(i=>financial(i.s)))fail('customer reference is ambiguous or monetary');refValues.forEach(i=>used.add(i));
    if(!(title.y>invoiceHeads[0].y&&invoiceHeads[0].y>dateHead.y&&dateHead.y>refHead.y&&refHead.y>termsHead.y&&termsHead.y>invoiceHeads[1].y))fail('invoice identity fields changed order');
    const page=find(all,/^Page \d+ of \d+$/i,'page count');if(clean(page.s)!=='Page 1 of 1')fail('the declared invoice page is incomplete');
    const bill=find(all,/^Bill to:$/i,'billing address heading'),jobHead=find(all,/^Job Location:$/i,'job location heading');
    const billing=all.filter(i=>i.x>right(bill)+3&&i.x<title.x-10&&i.y<bill.y+3&&i.y>jobHead.y+3);if(billing.length<2||billing.some(i=>financial(i.s)))fail('billing identity is incomplete or monetary');billing.forEach(i=>used.add(i));
    const subtotalHead=find(all,/^Subtotal:$/i,'subtotal heading'),summaryLeft=subtotalHead.x;
    const summaryPatterns={net:/^Subtotal:$/i,freight:/^Freight \(ex-GST\):$/i,gst:/^GST:$/i,gross:/^Total\(inc-GST\):$/i,paid:/^Paid to Date:$/i,due:/^Balance Due:$/i};
    const summaryRows=rows(all.filter(i=>i.x>=summaryLeft-3&&i.y<termsHead.y-3)),totals={},heads={};
    for(const [key,re]of Object.entries(summaryPatterns)){
      const row=one(summaryRows.filter(row=>{const price=row.t.filter(i=>moneyPattern.test(clean(i.s)));return re.test(join(row.t.filter(i=>!price.includes(i))));}),key+' summary row'),prices=row.t.filter(i=>moneyPattern.test(clean(i.s))),price=one(prices,key+' summary amount'),labelParts=row.t.filter(i=>i!==price);
      if(labelParts.some(i=>right(i)>=price.x-2)||Math.abs(right(price)-right(one(all.filter(i=>Math.abs(i.y-subtotalHead.y)<2&&i.x>right(subtotalHead)&&moneyPattern.test(clean(i.s))),'subtotal amount')))>6)fail('a financial summary amount is outside its printed column');
      totals[key]=amount(price.s,key+' total');heads[key]=row;row.t.forEach(i=>used.add(i));
    }
    if(Object.values(heads).some((row,n,a)=>n&&row.y>=a[n-1].y)||!cents(r2(totals.net+totals.freight+totals.gst),totals.gross)||totals.paid>totals.gross||!cents(r2(totals.gross-totals.paid),totals.due))fail('printed financial totals or paid balance do not reconcile');
    const conditions=find(all,/^Terms and Conditions\.$/i,'conditions heading'),certificate=find(all,/^Certificate of Test$/i,'electrical certificate heading');if(!(jobHead.y>conditions.y&&conditions.y>certificate.y&&conditions.y>heads.net.y&&certificate.y>heads.gross.y))fail('work, conditions or certificate sections changed order');
    const body=all.filter(i=>i.y<jobHead.y-3&&i.y>conditions.y+3),left=body.filter(i=>i.x<summaryLeft-6),bodyRows=rows(left);
    const materialRow=one(bodyRows.filter(row=>/^Materials:/i.test(row.s)),'materials charge'),labourRow=one(bodyRows.filter(row=>/^Labour:/i.test(row.s)),'labour charge');
    const materialMatch=materialRow.s.match(/^Materials:\s*(\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})$/i),labourMatch=labourRow.s.match(/^Labour:\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?)\s+Hours?\s+(\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})$/i);
    if(!materialMatch||!labourMatch||materialRow.y<=labourRow.y)fail('materials or labour quantity/charge is unreadable');
    const materials=amount(materialMatch[1],'materials charge'),labour=amount(labourMatch[2],'labour charge'),hours=num(labourMatch[1]);if(!(hours>0&&hours<=1e6))fail('labour hours are outside the supported range');
    const hourlyRate=+(labour/hours).toFixed(4);if(!Number.isFinite(hourlyRate)||hourlyRate>1e8||!cents(r2(hours*hourlyRate),labour))fail('the printed labour total cannot be represented by its billed hours');
    const jobPrice=one(body.filter(i=>i.x>=summaryLeft-6&&moneyPattern.test(clean(i.s))),'extended job total');if(Math.abs(right(jobPrice)-right(beside(invoiceHeads[0],/^\d+$/,'invoice number')))>4)fail('the extended job amount is outside its printed column');
    const location=one(bodyRows.filter(row=>Math.abs(row.y-jobPrice.y)<2),'job location text'),scopeRows=bodyRows.filter(row=>row.y<location.y-3&&row.y>materialRow.y+3);
    if(!scopeRows.length||!(location.y>materialRow.y&&labourRow.y>conditions.y)||[location,...scopeRows].some(row=>financial(row.s)))fail('job location or work scope is missing or monetary');
    const sourceJobLocation=location.s,scope=scopeRows.map(row=>row.s).join(' ');if(!cents(amount(jobPrice.s,'extended job total'),totals.net)||!cents(r2(materials+labour),totals.net))fail('materials and labour do not match the extended job and subtotal');
    if(bodyRows.length!==scopeRows.length+3)fail('an unassigned work or component row needs review');
    for(const row of [location,...scopeRows,materialRow,labourRow])row.t.forEach(i=>used.add(i));used.add(jobPrice);
    const banking=find(all,/^Banking Details$/i,'banking heading'),bankColumn=banking.x+200,bankName=find(all.filter(i=>i.x<bankColumn&&i.y<banking.y-3),/^A\.S\.A\.P\.? Electrical Contracting Pty Ltd$/i,'bank account holder'),bsb=find(all,/^BSB:$/i,'BSB heading'),account=find(all,/^ACC:$/i,'bank account heading');
    const bank=one(all.filter(i=>Math.abs(i.x-bankName.x)<3&&i.y<bankName.y-3&&i.y>bsb.y+3),'bank name');if(!/^[A-Za-z &.-]+$/.test(clean(bank.s)))fail('bank name is unreadable');used.add(bank);
    const bankField=(head,re,label)=>{const items=all.filter(i=>Math.abs(i.y-head.y)<3&&i.x>right(head)+3&&i.x<bankColumn);if(!items.length||!re.test(join(items).replace(/\s/g,'')))fail(label+' is unreadable');items.forEach(i=>used.add(i));};bankField(bsb,/^\d{3}-\d{3}$/,'bank BSB');bankField(account,/^\d{5,20}$/,'bank account');
    const mail=find(all,/^by mail$/i,'remittance heading');find(all,/^Detach this section and mail your cheque to\.\.\.$/i,'remittance instruction');const remitName=find(all.filter(i=>i.x>bankColumn&&i.y<mail.y-3),/^A\.S\.A\.P\.? Electrical Contracting Pty Ltd$/i,'remittance supplier');
    const remitAddress=all.filter(i=>i.x>=remitName.x-2&&i.y<remitName.y-3&&i.y>invoiceHeads[1].y+3),remitRows=rows(remitAddress);if(remitRows.length!==2||remitRows.some((row,n)=>row.s!==supplierAddressRows[n].s))fail('remittance supplier address differs from the invoice');remitAddress.forEach(i=>used.add(i));
    const remitDue=find(all,/^Amount Due:$/i,'remittance amount due heading'),remitValue=beside(remitDue,moneyPattern,'remittance amount due');if(!cents(amount(remitValue.s,'remittance amount due'),totals.due))fail('remittance amount due differs from the paid balance');
    const legalItems=all.filter(i=>i.x<summaryLeft-6&&right(i)<summaryLeft-6&&i.y<conditions.y-3&&i.y>banking.y+3),termItems=legalItems.filter(i=>i.y>certificate.y+3),certItems=legalItems.filter(i=>i.y<certificate.y-3);
    const termText=rows(termItems).map(row=>row.s).join(' '),certText=rows(certItems).map(row=>row.s).join(' ');
    if(!/^The goods supplied are the property of ASAP Electrical until the said invoice is paid in full\. You undertake to pay the account on or before the due date\.$/i.test(termText)||!/^For electrical installation this certifies that /i.test(certText)||!/complies with wiring rules AS\/NZS[\d.]+$/i.test(certText)||financial(certText))fail('the unpriced conditions or electrical certificate is incomplete or monetary');legalItems.forEach(i=>used.add(i));
    if(all.some(i=>!used.has(i)))fail('an unassigned source field, amount or quantity needs review');
    const metadata={supplier:'A.S.A.P. Electrical Contracting Pty Ltd',supplierAbn:'52602529353',invoiceNumber:reference,date,documentType:'Tax Invoice',sourceJobLocation,sourceReference:refValues[0]?clean(refValues[0].s):'',sourcePaymentTerms:clean(terms.s)};
    const out=[];for(const item of [{label:'Materials',quantity:1,unitCost:materials,amount:materials,measure:'EA',kind:'materials'},{label:'Labour: '+clean(labourMatch[1])+' Hours',quantity:hours,unitCost:hourlyRate,amount:labour,measure:'HR',kind:'labour'},...(totals.freight>0?[{label:'Freight',quantity:1,unitCost:totals.freight,amount:totals.freight,measure:'EA',kind:'freight'}]:[])])if(item.amount>0){const gstAmount=r2(item.amount*.1);out.push({...mk(item.label+' — '+scope+' | Job location: '+sourceJobLocation,item.quantity,item.unitCost,item.measure),amount:item.amount,gstAmount,grossAmount:r2(item.amount+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:reference,documentMetadata:{...metadata,chargeKind:item.kind,...(item.kind==='labour'?{billedHours:hours,derivedHourlyRate:hourlyRate}:{} )}});}
    const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));if(!out.length||!cents(sum('amount'),r2(totals.net+totals.freight))||!cents(sum('gstAmount'),totals.gst)||!cents(sum('grossAmount'),totals.gross))fail('component charges or line GST do not match the invoice totals');
    log('Read ASAP Electrical: '+out.length+' separate component charge(s); $'+sum('amount').toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.gross.toFixed(2)+'. Labour hours and their effective unit rate retained; the repeated job total and payment ledger are not added as charges.');return out;
  }

  function parseMetrixInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Metrix Group(?: Pty\. Ltd\.)?$/i.test(clean(i.s))||/^accounts@metrixgroup\.com\.au$/i.test(clean(i.s))||/^70\s*843\s*196\s*558$/.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Metrix invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];},find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label),right=i=>i.x+i.w,used=new Set();
    const rows=items=>{const out=[];for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=out.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});}out.forEach(r=>r.t.sort((a,b)=>a.x-b.x));return out;},text=row=>clean(row.t.map(i=>i.s).join(' '));
    const chargeClaim=s=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(s)&&/\d/.test(s);
    const financial=s=>/[$€£¥]|\d[\d,]*\.\d+/.test(clean(s))||chargeClaim(s);
    const money=(item,label)=>{const s=clean(item.s).replace(/^\$\s*/, '');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(item);return Math.round(n*100);};
    const date=(s,label)=>{const m=clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);if(!m)fail(label+' is invalid');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()!==+m[2]-1||d.getUTCDate()!==+m[1])fail(label+' is not a calendar date');return m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0');};
    const safeText=(value,label)=>{const s=clean(value);if(!s||s.length>350||financial(s))fail(label+' is missing or monetary');return s;};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page shipment invoice is supported');
    if(new Set(all.map(i=>[i.page,i.x,i.y,i.w,i.s].join('|'))).size!==all.length)fail('a text fragment is duplicated');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|RMB|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const title=find(all,/^TAX INVOICE$/i,'tax invoice title'),shipment=find(all,/^SHIPMENTS$/i,'shipments title'),sold=find(all,/^Sold To:$/i,'billing address heading'),ship=find(all,/^Ship To:$/i,'shipping address heading');
    if(!(title.y>shipment.y&&shipment.y>sold.y)||Math.abs(sold.y-ship.y)>2||sold.x>=ship.x)fail('invoice and address sections changed order');[title,shipment,sold,ship].forEach(i=>used.add(i));
    const h={part:find(all,/^Part No\.$/i,'part column'),description:find(all,/^Description$/i,'description column'),quantity:find(all,/^Quantity$/i,'quantity column'),price:find(all,/^Price$/i,'price column'),amount:find(all,/^Amount$/i,'amount column')};
    const keys=Object.keys(h);if(keys.some((key,n)=>Math.abs(h[key].y-h.description.y)>2||n&&h[key].x<=h[keys[n-1]].x)||sold.y<=h.description.y)fail('the goods columns are unrecognised');Object.values(h).forEach(i=>used.add(i));
    const invoiceHeads=all.filter(i=>/^Invoice:/i.test(clean(i.s))).sort((a,b)=>b.y-a.y);if(invoiceHeads.length!==2)fail('the header and repeated invoice identifiers are incomplete');
    const ids=invoiceHeads.map(i=>{const m=clean(i.s).match(/^Invoice:\s*(\d+)$/i);if(!m)fail('an invoice identifier is invalid');used.add(i);return m[1];}),reference=ids[0];
    if(ids.some(id=>id!==reference)||!(shipment.y>invoiceHeads[0].y&&invoiceHeads[0].y>sold.y)||!(invoiceHeads[1].y>h.description.y+2&&invoiceHeads[1].y<h.description.y+8)||invoiceHeads[1].x>=h.part.x)fail('the repeated invoice number or its position disagrees with the header');
    const headerDate=find(all.filter(i=>i.y>sold.y),/^Date:/i,'invoice date'),dateMatch=clean(headerDate.s).match(/^Date:\s*(\d{1,2}\/\d{1,2}\/\d{4})$/i);if(!dateMatch||headerDate.y>=invoiceHeads[0].y)fail('the labelled invoice date is invalid');const invoiceDate=date(dateMatch[1],'invoice date');used.add(headerDate);
    const abnHeads=all.filter(i=>/^ABN$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y);if(abnHeads.length!==2||abnHeads[0].y<=sold.y||abnHeads[1].y>=100)fail('the header and footer supplier ABN fields are incomplete');
    for(const head of abnHeads){const value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+2&&/^\d[\d ]*$/.test(clean(i.s))),'supplier ABN');if(clean(value.s).replace(/\D/g,'')!=='70843196558')fail('supplier ABN changed');used.add(head);used.add(value);}
    const artifact=one(all.filter(i=>i.y>h.description.y+2&&i.y<h.description.y+8&&i.x>right(h.part)&&i.x<h.description.x&&isNum(i.s)),'zero-valued table header artifact');if(clean(artifact.s)!=='0.000')fail('the table header contains an unsupported numeric value');used.add(artifact);
    const field=(re,label,left,rightBound)=>{const head=find(all,re,label+' heading'),value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+1&&i.x<rightBound),'source '+label);if(head.x<left||head.y<=h.description.y||head.y>=sold.y)fail(label+' is outside its source header');used.add(head);used.add(value);return{head,value};};
    const customerOrder=field(/^Customer PO #:$/i,'customer order',0,230),project=field(/^Project:$/i,'project',0,230),salesRep=field(/^Sales Rep:$/i,'sales representative',230,390),terms=field(/^Terms:$/i,'payment terms',230,390),ordered=field(/^Ordered:$/i,'order date',230,390),packing=field(/^Packing Slip:$/i,'packing slip',390,620),carrier=field(/^Ship Via:$/i,'shipping carrier',390,620),shipped=field(/^Ship Date:$/i,'shipping date',390,620);
    const sourcePurchaseOrderNumber=safeText(customerOrder.value.s,'customer order reference'),sourceProject=safeText(project.value.s,'source project'),sourceSalesRepresentative=safeText(salesRep.value.s,'sales representative'),sourcePaymentTerms=safeText(terms.value.s,'payment terms'),sourceShippingCarrier=safeText(carrier.value.s,'shipping carrier'),orderDate=date(ordered.value.s,'order date'),shipDate=date(shipped.value.s,'shipping date');
    const packingSlipNumber=clean(packing.value.s);if(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$/.test(packingSlipNumber))fail('packing slip reference is invalid');
    const phoneValues=[];
    for(const head of all.filter(i=>/^(?:Phone:|Fax:)$/i.test(clean(i.s)))){const value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+2&&i.x<235),'contact phone or fax');if(!/^\+?[\d ()-]{6,}$/.test(clean(value.s)))fail('a contact number is invalid');used.add(head);used.add(value);phoneValues.push({head,value});}
    if(phoneValues.filter(v=>/^Phone:$/i.test(v.head.s)).length!==2||phoneValues.filter(v=>/^Fax:$/i.test(v.head.s)).length!==1)fail('contact phone or fax fields are incomplete');
    const emailHead=find(all,/^EMail:$/i,'accounts email heading'),emailValue=one(all.filter(i=>Math.abs(i.y-emailHead.y)<2&&i.x>right(emailHead)+2&&i.x<300),'accounts email');if(clean(emailValue.s).toLowerCase()!=='accounts@metrixgroup.com.au')fail('supplier accounts email changed');[emailHead,emailValue].forEach(i=>used.add(i));
    const totalsHeads=['Sub Total','GST','Total','Credits','Balance Due'].map(label=>find(all,new RegExp('^'+label+'$','i'),label+' summary heading'));if(totalsHeads.some((head,n)=>head.x<=h.quantity.x||head.y>=h.description.y||n&&head.y>=totalsHeads[n-1].y))fail('the financial summary order or position changed');
    const totals=totalsHeads.map((head,n)=>{const value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3),'summary amount');if(Math.abs(right(value)-right(h.amount))>28)fail('a summary amount is outside the amount column');used.add(head);return money(value,['subtotal','GST','gross','credits','balance'][n]);});
    const [net,gst,gross,credits,balance]=totals;if(net<=0||Math.round(net*.1)!==gst||net+gst!==gross||credits>gross||gross-credits!==balance)fail('the billed subtotal, GST, total, credits or balance do not reconcile');
    const body=all.filter(i=>i.y<h.description.y-3&&i.y>totalsHeads[0].y+3),quantityLeft=h.quantity.x-8,priceLeft=(right(h.quantity)+h.price.x)/2,amountLeft=(right(h.price)+h.amount.x)/2,descriptionLeft=right(h.part)+5;
    const amount=one(body.filter(i=>i.x>=amountLeft),'billed extended amount'),line=body.filter(i=>Math.abs(i.y-amount.y)<2),quantityCell=one(line.filter(i=>i.x>=quantityLeft&&i.x<priceLeft),'billed area quantity'),rateCell=one(line.filter(i=>i.x>=priceLeft&&i.x<amountLeft),'unit area price'),code=one(line.filter(i=>i.x<descriptionLeft),'part number');
    const qm=clean(quantityCell.s).match(/^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,3})?)\s+SQM$/i),quantity=qm?num(qm[1]):NaN;if(!(quantity>0&&quantity<=1e6)||!/^[A-Z][A-Z0-9._/-]*$/i.test(clean(code.s)))fail('the billed SQM quantity or part code is invalid');
    const unitCents=money(rateCell,'unit area price'),amountCents=money(amount,'billed line amount');if(unitCents<=0||Math.round(quantity*unitCents)!==amountCents||amountCents!==net)fail('billed SQM quantity times price does not match the extended subtotal');[code,quantityCell].forEach(i=>used.add(i));
    const detail=body.filter(i=>i.x>=descriptionLeft&&right(i)<quantityLeft),detailRows=rows(detail);if(!detailRows.length||Math.abs(detailRows[0].y-amount.y)>2)fail('the wrapped goods description is missing');
    const primary=text(detailRows[0]);safeText(primary,'primary goods description');
    const quoteMatch=text(detailRows[1]||{t:[]}).match(/^Quote:\s*([A-Za-z0-9][A-Za-z0-9._/-]{0,49})$/i);if(!quoteMatch||!/^<[A-Z][A-Z0-9._/-]*>$/i.test(text(detailRows[2]||{t:[]})))fail('the supplier quote or description marker is missing or malformed');
    const thicknessIndex=detailRows.findIndex(row=>/^Thickness:/i.test(text(row)));if(thicknessIndex<4||thicknessIndex>13||!/^Pattern:\s*\S/i.test(text(detailRows[3])))fail('the complete wrapped pattern is missing');
    const patternRows=detailRows.slice(3,thicknessIndex);if(patternRows.some(row=>financial(text(row))||isNum(text(row))))fail('the pattern description contains an unsupported monetary claim');
    const specifications=[['Thickness',/^Thickness:\s*(\d+(?:\.\d+)?)mm$/i],['Material Type',/^Material Type:\s*(.+)$/i],['Material Hardness',/^Material Hardness:\s*(.+)$/i],['Finish',/^Finish:\s*(.+)$/i],['Undercoat',/^Undercoat:\s*(.+)$/i],['Topcoat',/^Topcoat:\s*(.+)$/i],['Open Area',/^Open Area:\s*(.+)$/i],['Borders',/^Borders:\s*(Yes|No)$/i],['Fixing Holes',/^Fixing Holes:\s*(Yes|No)$/i],['CSK Holes',/^CSK Holes:\s*(Yes|No)$/i],['Dot Font Labels',/^Dot Font Labels:\s*(.+)$/i],['Panel Type',/^Panel Type:\s*(.+)$/i],['Installation System',/^Installation System:\s*(.+)$/i],['Total QTY',/^Total QTY:\s*(\d+)\s+panels?$/i],['Total SQM',/^Total SQM:\s*(\d+(?:\.\d{1,3})?)m2$/i]];
    if(detailRows.length!==thicknessIndex+specifications.length+1)fail('a required specification, panel count or area is missing or duplicated');
    let panelCount,thickness;
    specifications.forEach(([label,re],n)=>{const value=text(detailRows[thicknessIndex+n]),match=value.match(re);if(!match)fail(label+' is missing, duplicated or unsupported');if(label==='Thickness'){thickness=Number(match[1]);if(!(thickness>0&&thickness<=1e6))fail('physical thickness is invalid');}else if(label==='Total QTY'){panelCount=Number(match[1]);if(!(panelCount>0&&panelCount<=1e6))fail('the physical panel count is invalid');}else if(label==='Total SQM'){if(Math.abs(Number(match[1])-quantity)>1e-6)fail('the descriptive total SQM differs from billed SQM');}else safeText(match[1],label);});
    const panelMarker=text(detailRows[detailRows.length-1]);if(!/^P\d+$/i.test(panelMarker))fail('the final panel marker is invalid');detail.forEach(i=>used.add(i));
    if(body.some(i=>!used.has(i)))fail('an unassigned goods, quantity or financial cell needs review');
    const paymentRef=find(all,/^Payment Reference:/i,'payment reference'),paymentMatch=clean(paymentRef.s).match(/^Payment Reference:\s*(INV\s*(\d+))$/i);if(!paymentMatch||paymentMatch[2]!==reference||paymentRef.y>=totalsHeads[0].y||paymentRef.y<=totalsHeads[4].y)fail('the payment reference disagrees with the current invoice');used.add(paymentRef);
    const deposit=find(all,/^By Direct Deposit$/i,'direct deposit heading'),card=find(all,/^By Credit Card$/i,'credit card heading'),notice=find(all,/^For new customers, please contact our accounts team for verification\.$/i,'payment information notice');if(Math.abs(deposit.y-card.y)>2||deposit.y>=paymentRef.y||notice.y>=totalsHeads[4].y)fail('payment information positions changed');[deposit,card,notice].forEach(i=>used.add(i));
    const bank=find(all,/^Bank:/i,'payment bank'),bsb=find(all,/^BSB:/i,'payment BSB'),account=find(all,/^Account:/i,'payment account');
    if(!/^Bank:\s*\S/i.test(clean(bank.s))||financial(clean(bank.s).replace(/^Bank:/i,''))||!/^BSB:\s*\d{3}-?\d{3}$/.test(clean(bsb.s))||!/^Account:\s*\d{6,20}$/.test(clean(account.s))||!(deposit.y>bank.y&&bank.y>bsb.y&&bsb.y>account.y&&account.y>notice.y))fail('the payment bank information is invalid');[bank,bsb,account].forEach(i=>used.add(i));
    const cardPhone=find(all,/^Ph:/i,'card-payment phone'),phoneMatch=clean(cardPhone.s).match(/^Ph:\s*([\d ()+-]+)$/i),supplierPhone=one(phoneValues.filter(v=>/^Phone:$/i.test(v.head.s)&&v.head.y>sold.y),'supplier phone');if(!phoneMatch||phoneMatch[1].replace(/\D/g,'')!==clean(supplierPhone.value.s).replace(/\D/g,''))fail('the payment contact differs from the supplier phone');used.add(cardPhone);
    const cardTerms=all.filter(i=>i.x>=card.x-2&&i.x<h.quantity.x&&i.y<card.y-2&&i.y>cardPhone.y+2),cardText=rows(cardTerms).map(text).join(' '),cardMatch=cardText.match(/^Credit Card payment will incur a (\d+(?:\.\d+)?)% surcharge$/i);if(!cardMatch||!(Number(cardMatch[1])>0&&Number(cardMatch[1])<=100))fail('the conditional card surcharge contains an unsupported amount or charge');cardTerms.forEach(i=>used.add(i));
    if(all.some(i=>i.x<h.quantity.x&&i.y<paymentRef.y+2&&i.y>notice.y-2&&!used.has(i)))fail('an unassigned payment instruction or charge needs review');
    const footer=all.filter(i=>i.y<100),company=find(footer,/^Metrix Group$/i,'supplier footer name'),suffix=find(footer,/^Pty\. Ltd\.$/i,'supplier footer name continuation');if(Math.abs(company.y-suffix.y)>2||suffix.x<=right(company)||right(suffix)>=abnHeads[1].x)fail('the supplier legal name is incomplete');[company,suffix].forEach(i=>used.add(i));
    const pageHead=find(footer,/^Page:$/i,'page heading'),pageValue=one(footer.filter(i=>Math.abs(i.y-pageHead.y)<2&&i.x>right(pageHead)+2),'page number');if(clean(pageValue.s)!=='1 of 1')fail('the declared shipment invoice is incomplete');[pageHead,pageValue].forEach(i=>used.add(i));
    const footerLabels=['A','P','F','E','W'],footerHeads=footerLabels.map(label=>find(footer,new RegExp('^'+label+'$'),'footer '+label));
    footerHeads.forEach((head,n)=>{const next=footerHeads.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x).sort((a,b)=>a.x-b.x)[0],bound=next?next.x-2:450,value=one(footer.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+2&&i.x<bound),'footer '+footerLabels[n]+' value');const s=clean(value.s);if(n===0)safeText(s,'supplier address');else if(n===1||n===2){if(!/^\+?[\d ()-]{6,}$/.test(s))fail('supplier footer contact is invalid');const expected=n===1?supplierPhone.value:one(phoneValues.filter(v=>/^Fax:$/i.test(v.head.s)),'supplier fax').value;if(s.replace(/\D/g,'')!==clean(expected.s).replace(/\D/g,''))fail('supplier footer contact disagrees with its header');}else if(n===3){if(!/^sales@metrixgroup\.com\.au$/i.test(s))fail('supplier footer email changed');}else if(!/^metrixgroup\.com\.au$/i.test(s))fail('supplier footer website changed');[head,value].forEach(i=>used.add(i));});
    const printed=find(footer,/^\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}:\d{2}\s+(?:AM|PM)$/i,'print timestamp'),printMatch=clean(printed.s).match(/^(\S+)\s+(\d{1,2}):(\d{2}):(\d{2})\s+(AM|PM)$/i);date(printMatch[1],'print date');if(+printMatch[2]<1||+printMatch[2]>12||+printMatch[3]>59||+printMatch[4]>59||printed.y>=company.y)fail('the print timestamp is invalid');used.add(printed);
    const unused=all.filter(i=>!used.has(i));if(unused.some(i=>financial(i.s)||isNum(i.s))||rows(unused).some(row=>chargeClaim(text(row))))fail('an unassigned header, footer or source note contains a financial claim');
    const documentMetadata={supplier:'Metrix Group Pty. Ltd.',supplierAbn:'70843196558',invoiceNumber:reference,date:invoiceDate,sourcePurchaseOrderNumber,sourceProject,sourceSalesRepresentative,sourcePaymentTerms,sourceShippingCarrier,orderDate,shipDate,packingSlipNumber,sourceQuoteNumber:quoteMatch[1],sourcePaymentReference:clean(paymentMatch[1]).replace(/\s/g,''),sourcePrintTimestamp:clean(printed.s),documentType:'Tax Invoice'};
    const description=clean(code.s)+' '+[primary,text(detailRows[1]),text(detailRows[2]),patternRows.map(text).join(' '),...detailRows.slice(thicknessIndex).map(text)].join(' | ');
    log('Read Metrix invoice: 1 SQM-priced product charge; $'+(net/100).toFixed(2)+' ex GST + $'+(gst/100).toFixed(2)+' GST = $'+(gross/100).toFixed(2)+'. Printed area retained; physical panel count and finish are descriptive. Credits and balance are payment-ledger values, not product charges.');
    return[{...mk(description,quantity,unitCents/100,'M2'),amount:net/100,gstAmount:gst/100,grossAmount:gross/100,tax:'GST Applied',gstCalculated:false,supplierRef:reference,documentMetadata,check:'check'}];
  }

  function parseIntegrityDoorInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Integrity Door Services Pty Ltd$/i.test(clean(i.s))||/^70\s*677\s*674\s*538$/.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Integrity Door Services invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label),right=i=>i.x+i.w,used=new Set();
    const rows=items=>{const out=[];for(const i of [...items].sort((a,b)=>a.page-b.page||b.y-a.y||a.x-b.x)){const row=out.find(r=>r.page===i.page&&Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({page:i.page,y:i.y,t:[i]});}out.forEach(r=>r.t.sort((a,b)=>a.x-b.x));return out;};
    const text=row=>clean(row.t.map(i=>i.s).join(' '));
    const chargeClaim=s=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)\s*(?:(?:of|is)\s*|[:=]\s*)?\$?\s*[+-]?\d/i.test(s);
    const money=(item,label)=>{const s=clean(item.s);if(!/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(item);return Math.round(n*100);};
    const date=(s,label)=>{const m=clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);if(!m)fail(label+' is invalid');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()!==+m[2]-1||d.getUTCDate()!==+m[1])fail(label+' is not a calendar date');return{time:d.getTime(),iso:m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0')};};
    const scopeMoney=s=>{
      if(/[$€£¥]/.test(s)||chargeClaim(s)||isNum(s))return true;
      const withoutDates=clean(s).replace(/\b(?:(\d{1,2})-)?(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g,(_,start,end,month,year)=>{const last=date(end+'/'+month+'/'+year,'service date'),first=date((start||end)+'/'+month+'/'+year,'service date');if(first.time>last.time)fail('a service-date range is reversed');return' ';});
      const physical=withoutDates.replace(/\b\d+(?:[/.]\d+)?\s*(?:mm|cm|m|ft|hp|v|h|w)\b/gi,' ');
      return /\d[\d,]*\.\d+/.test(physical)||/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(s)&&/\d/.test(withoutDates);
    };
    if(new Set(all.map(i=>JSON.stringify([i.page,i.x,i.y,i.w,clean(i.s)]))).size!==all.length)fail('a source fragment is duplicated');
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    if(pages.length!==3||pages.some((page,n)=>page!==n+1))fail('all three invoice and supporting pages are required');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|RMB|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const perPage=pages.map(page=>all.filter(i=>i.page===page)),footers=[];
    for(let n=0;n<pages.length;n++){
      const pageRows=rows(perPage[n]),footer=one(pageRows.filter(row=>row.t.some(i=>/^Page(?:\s|$)/i.test(clean(i.s)))),'page '+(n+1)+' footer');
      if(text(footer)!=='Page '+(n+1)+' of 3'||footer.y>100)fail('the declared page sequence is incomplete or changed');footer.t.forEach(i=>used.add(i));footers.push(footer);
    }
    const first=perPage[0],supplier=find(first,/^Integrity Door Services Pty Ltd$/i,'supplier name'),abnHead=find(first,/^ABN\.$/i,'supplier ABN heading');
    const beside=(head,items,label)=>one(items.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+2),label);
    const abn=beside(abnHead,first,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='70677674538'||!/^\d[\d ]*$/.test(clean(abn.s))||supplier.y<=abnHead.y)fail('supplier ABN or identity positions changed');[supplier,abnHead,abn].forEach(i=>used.add(i));
    const phoneHead=find(first,/^Ph\.$/i,'supplier phone heading'),phoneValue=beside(phoneHead,first,'supplier phone');if(!/^\+?[\d ()-]{6,}$/.test(clean(phoneValue.s)))fail('supplier phone is invalid');[phoneHead,phoneValue].forEach(i=>used.add(i));
    const licenceHead=find(first,/^QBCC Lic No\.$/i,'supplier licence heading'),licence=beside(licenceHead,first,'supplier licence');if(!/^\d{5,20}$/.test(clean(licence.s)))fail('supplier licence is invalid');[licenceHead,licence].forEach(i=>used.add(i));
    const title=find(first,/^TAX INVOICE$/i,'tax invoice title'),descriptionHead=find(first,/^Description$/i,'scope description heading');if(!(abnHead.y>title.y&&title.y>descriptionHead.y))fail('the supplier, invoice and scope sections changed order');[title,descriptionHead].forEach(i=>used.add(i));
    const header=first.filter(i=>i.y>descriptionHead.y+3&&i.y<title.y+2);
    const headerField=(re,label)=>{const head=find(header,re,label+' heading'),value=beside(head,header,label);used.add(head);used.add(value);return{head,value};};
    const invoiceField=headerField(/^Invoice Number$/i,'invoice number'),dateField=headerField(/^Invoice Date$/i,'invoice date'),referenceField=headerField(/^Reference$/i,'source reference'),orderField=headerField(/^Customer Order No$/i,'customer order number');
    const reference=clean(invoiceField.value.s);if(!/^\d+$/.test(reference))fail('the invoice number is invalid');const invoiceDate=date(dateField.value.s,'invoice date');
    if(!(invoiceField.head.y>dateField.head.y&&dateField.head.y>referenceField.head.y&&referenceField.head.y>orderField.head.y))fail('invoice identity fields changed order');
    const sourceReference=clean(referenceField.value.s),sourcePurchaseOrderNumber=clean(orderField.value.s);
    if(!/^[A-Za-z0-9][A-Za-z0-9 /._-]{0,119}$/.test(sourceReference)||!sourcePurchaseOrderNumber||sourcePurchaseOrderNumber.length>120||/[$€£¥]/.test(sourcePurchaseOrderNumber)||chargeClaim(sourceReference)||chargeClaim(sourcePurchaseOrderNumber))fail('the source reference or purchase order is invalid');
    const siteHead=find(header,/^Site Address$/i,'source site heading'),siteItems=header.filter(i=>i.x>right(siteHead)+5&&i.y<orderField.head.y-3&&i.y>descriptionHead.y+3);
    if(!siteItems.length||siteItems.length>5||siteItems.some(i=>scopeMoney(i.s)))fail('the source site address is missing or monetary');used.add(siteHead);siteItems.forEach(i=>used.add(i));const sourceSiteAddress=rows(siteItems).map(text).join(' ');
    const itemHead=find(first,/^Item$/i,'item column'),itemBand=first.filter(i=>Math.abs(i.y-itemHead.y)<2),heading=(re,label)=>find(itemBand,re,label);
    const h={item:itemHead,qty:heading(/^Quantity$/i,'quantity column'),price:heading(/^Unit Charge$/i,'unit charge column'),amount:heading(/^Subtotal$/i,'extended charge column')};
    const keys=Object.keys(h);if(!(descriptionHead.y>h.item.y)||keys.some((key,n)=>n&&h[key].x<=h[keys[n-1]].x))fail('the charge column order changed');Object.values(h).forEach(i=>used.add(i));
    const summaryInput=first.filter(i=>i.y<h.item.y-3&&i.x>h.qty.x),labels=['Subtotal','Total GST','Invoice Total','Total Payments','Amount Due'],summaryHeads=labels.map(label=>one(summaryInput.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),label+' summary heading'));
    if(summaryHeads.some((head,n)=>n&&head.y>=summaryHeads[n-1].y))fail('the invoice financial summary order changed');
    const summary=summaryHeads.map((head,n)=>{const value=beside(head,summaryInput,labels[n]+' amount');if(Math.abs(right(value)-right(h.amount))>3)fail('a summary value is outside its printed amount column');used.add(head);return money(value,labels[n]);});
    const [net,gst,gross,paid,due]=summary;if(net<=0||Math.round(net*.1)!==gst||net+gst!==gross||paid>gross||gross-paid!==due)fail('current invoice subtotal, GST, total, payments or balance do not reconcile');
    const itemBody=first.filter(i=>i.y<h.item.y-3&&i.y>summaryHeads[0].y+3),itemRows=rows(itemBody);if(itemRows.length!==1)fail('exactly one complete balance-invoice charge is required');
    const chargeRow=itemRows[0],limits=[h.qty.x-8,h.price.x-8,h.amount.x-8],fields=['item','qty','price','amount'],cells=Object.fromEntries(fields.map(key=>[key,[]]));
    for(const i of chargeRow.t){let n=0;while(n<limits.length&&i.x>=limits[n])n++;cells[fields[n]].push(i);}
    const billedLabel=one(cells.item,'balance item label'),qty=one(cells.qty,'balance quantity'),price=one(cells.price,'balance unit charge'),extended=one(cells.amount,'balance extended charge');
    if(!/^Balance Tax Invoice$/i.test(clean(billedLabel.s))||!/^\d+(?:\.\d{1,3})?$/.test(clean(qty.s)))fail('the balance item or quantity is unsupported');
    const quantity=num(qty.s),unitCents=money(price,'unit charge'),amountCents=money(extended,'extended charge');if(!(quantity>0&&quantity<=1e6)||unitCents<=0||Math.round(quantity*unitCents)!==amountCents||amountCents!==net)fail('balance quantity, unit charge or extended amount does not reconcile');chargeRow.t.forEach(i=>used.add(i));
    const scope=first.filter(i=>i.y<descriptionHead.y-3&&i.y>h.item.y+3),scopeTitle=find(scope,/^BALANCE TAX INVOICE$/i,'balance scope title'),exclusionsHead=find(scope,/^\*\* EXCLUSIONS \*\*$/i,'exclusions heading');
    if(!(descriptionHead.y>scopeTitle.y&&scopeTitle.y>exclusionsHead.y&&exclusionsHead.y>h.item.y))fail('the balance scope or exclusions changed order');
    const workItems=scope.filter(i=>i.y<scopeTitle.y-2&&i.y>exclusionsHead.y+2);if(!workItems.length||workItems.some(i=>Math.abs(i.x-descriptionHead.x)>3||scopeMoney(i.s)))fail('the service scope is missing, monetary or outside its description column');
    const exclusionItems=scope.filter(i=>i.y<exclusionsHead.y-2),exclusionRows=rows(exclusionItems),exclusions=[];
    for(const row of exclusionRows){const bullet=row.t.filter(i=>/^[•]$/.test(clean(i.s))),words=row.t.filter(i=>!bullet.includes(i));if(bullet.length>1||!words.length||words.some(i=>Math.abs(i.x-descriptionHead.x-36)>3||scopeMoney(i.s)))fail('an exclusion is missing, monetary or outside its description column');const value=clean(words.map(i=>i.s).join(' '));if(bullet.length){if(Math.abs(bullet[0].x-descriptionHead.x-18)>3)fail('an exclusion bullet moved');exclusions.push(value);}else{if(!exclusions.length)fail('an exclusion continuation has no bullet');exclusions[exclusions.length-1]+=' '+value;}}
    if(!exclusions.length||scope.length!==workItems.length+exclusionItems.length+2)fail('the balance scope has an unsupported section');scope.forEach(i=>used.add(i));
    const historyHead=find(first,/^Job Invoice Summary$/i,'job invoice summary'),dueHead=find(first,/^Due Date:/i,'payment due date');
    if(!(summaryHeads[4].y>historyHead.y&&historyHead.y>dueHead.y))fail('the current balance, history and payment sections changed order');
    const dueMatch=clean(dueHead.s).match(/^Due Date:\s*(\d{1,2}\/\d{1,2}\/\d{4})$/);if(!dueMatch)fail('the due date is invalid');const dueDate=date(dueMatch[1],'due date');if(dueDate.time<invoiceDate.time)fail('the due date precedes the invoice date');used.add(dueHead);used.add(historyHead);
    const historyItems=first.filter(i=>i.y<historyHead.y-3&&i.y>dueHead.y+3),historyRows=rows(historyItems),historyHeader=one(historyRows.filter(row=>row.t.some(i=>/^Invoice Number$/i.test(clean(i.s)))),'history column headings');
    const historyLabels=['Invoice Number','Invoice Date','Invoice Total (inc GST)','Payments Received','Balance Due'],hh=historyLabels.map(label=>one(historyHeader.t.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),'history '+label));
    if(historyHeader.t.length!==5||hh.some((head,n)=>n&&head.x<=hh[n-1].x))fail('the history columns are incomplete or changed');historyHeader.t.forEach(i=>used.add(i));
    const historyBody=historyRows.filter(row=>row!==historyHeader);if(!historyBody.length||historyBody.length>100||historyBody.some(row=>row.y>=historyHeader.y))fail('the job invoice history is incomplete');
    const historyLimits=hh.slice(1).map(head=>head.x-8),seen=new Set();let matched=0;
    for(const row of historyBody){const groups=Array.from({length:5},()=>[]);for(const i of row.t){let n=0;while(n<historyLimits.length&&i.x>=historyLimits[n])n++;groups[n].push(i);}const values=groups.map((items,n)=>one(items,'history '+historyLabels[n]+' value'));
      const id=clean(values[0].s);if(!/^\d+$/.test(id)||seen.has(id))fail('a history invoice reference is invalid or duplicated');seen.add(id);const historicalDate=date(values[1].s,'history invoice date'),historicalGross=money(values[2],'history invoice total'),historicalPaid=money(values[3],'history payment'),historicalDue=money(values[4],'history balance');
      if(historicalGross<=0||historicalPaid>historicalGross||historicalGross-historicalPaid!==historicalDue)fail('a history payment or balance does not reconcile');
      if(id===reference){matched++;if(historicalDate.iso!==invoiceDate.iso||historicalGross!==gross||historicalPaid!==paid||historicalDue!==due)fail('the current history entry differs from the current invoice');}values.forEach(i=>used.add(i));
    }
    if(matched!==1)fail('the current invoice is missing or duplicated in job history');
    const paymentLabels=['Bank','Account Name','BSB','Account No','Credit card payments'],bankHeads=paymentLabels.map(label=>one(first.filter(i=>i.y<dueHead.y&&i.y>footers[0].y+3&&clean(i.s).toLowerCase()===label.toLowerCase()),'payment '+label+' heading'));
    const bankValues=bankHeads.map((head,n)=>{if(n&&head.y>=bankHeads[n-1].y)fail('payment bank fields changed order');const value=beside(head,first,'payment '+paymentLabels[n]);const s=clean(value.s);if(n===2?!/^\d{3}[ -]?\d{3}$/.test(s):n===3?!/^\d{6,20}$/.test(s):!s||scopeMoney(s))fail('a payment bank field is invalid');used.add(head);used.add(value);return value;});
    if(first.some(i=>i.y<dueHead.y-3&&i.y>footers[0].y+3&&!used.has(i)))fail('an unassigned payment section item needs review');
    const secondBody=perPage[1].filter(i=>!used.has(i)),phoneNote=one(secondBody,'phone-payment continuation');const phoneMatch=clean(phoneNote.s).match(/^Please contact us on ([\d ()+-]+) to process phone payments\.$/i);
    if(!phoneMatch||phoneMatch[1].replace(/\D/g,'')!==clean(phoneValue.s).replace(/\D/g,''))fail('the phone-payment continuation is missing or changed');used.add(phoneNote);
    const terms=perPage[2].filter(i=>!used.has(i)),notesHead=find(terms,/^Notes$/i,'statutory notes heading'),intro=find(terms,/^This is a claim made under the respective Act applicable to the State in which the Site Address is located, as follows:$/i,'statutory notes introduction');if(notesHead.y<=intro.y)fail('the statutory notes sections changed order');[notesHead,intro].forEach(i=>used.add(i));
    const statutes=['New South Wales: Building and Construction Industry Security of Payment Act 1999;','Victoria: Building & Construction Industry Security of Payment Act 2002;','Queensland: Building Industry Fairness (Security of Payment) Act 2017;','Australian Capital Territory: Building and Construction Industry (Security of Payment) Act 2009;','South Australia: Building and Construction Industry Security of Payment Act 2009;','Tasmania: Building and Construction Industry Security of Payment Act 2009;','Western Australia: Construction Contracts Act 2004;','Northern Territory: Construction Contracts (Security of Payments) Act 2004.'];
    let previous=intro.y;
    for(const statement of statutes){const item=one(terms.filter(i=>clean(i.s)===statement),'statutory provision'),bullet=one(terms.filter(i=>Math.abs(i.y-item.y)<2&&i.x<item.x&&/^[-–—]$/.test(clean(i.s))),'statutory bullet');if(item.y>=previous)fail('statutory provisions changed order');previous=item.y;[item,bullet].forEach(i=>used.add(i));}
    const ownershipHead=find(terms,/^PLEASE NOTE:$/i,'ownership notice'),ownership=beside(ownershipHead,terms,'ownership declaration'),ownershipMatch=clean(ownership.s).match(/^All Goods remain the property of (.+ Pty Ltd) until paid in full\.$/i);if(!ownershipMatch||scopeMoney(ownershipMatch[1])||ownershipHead.y>=previous)fail('the ownership declaration changed');[ownershipHead,ownership].forEach(i=>used.add(i));
    const legalParty=ownershipMatch[1],escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),partyPattern=escape(legalParty).replace(/Pty Ltd/i,'Pty L(?:t|i)d');
    const securityItems=terms.filter(i=>!used.has(i));if(!securityItems.length||securityItems.some(i=>i.y>=ownershipHead.y))fail('the security-interest terms are incomplete');const securityText=rows(securityItems).map(text).join(' ');
    const securityPattern=new RegExp('^The Terms of Trade, this Invoice and any similar document issued under by '+partyPattern+' constitute a security agreement for the purposes of the Personal Property Securities Act 2009 \\(Cth\\) and may create a security interest in all previously supplied and future supply, of Goods by '+partyPattern+' to you\\.$','i');
    if(!securityPattern.test(securityText))fail('the security-interest terms contain an unsupported section or amount');securityItems.forEach(i=>used.add(i));
    const unused=all.filter(i=>!used.has(i));if(unused.some(i=>/[$€£¥]|\d[\d,]*\.\d+/.test(clean(i.s))||isNum(i.s))||rows(unused).some(row=>row.t.some(i=>chargeClaim(i.s))||row.t.some(i=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(i.s))&&row.t.some(i=>/\d/.test(i.s))))fail('an unassigned header, footer or financial token needs review');
    const documentMetadata={supplier:'Integrity Door Services Pty Ltd',supplierAbn:'70677674538',invoiceNumber:reference,date:invoiceDate.iso,dueDate:dueDate.iso,sourceReference,sourcePurchaseOrderNumber,sourceSiteAddress,documentType:'Tax Invoice'};
    const description=clean(billedLabel.s)+' — '+rows(workItems).map(text).join(' ')+' | Exclusions: '+exclusions.join(' ');
    log('Read Integrity Door Services: 1 current balance-invoice charge; $'+(net/100).toFixed(2)+' ex GST + $'+(gst/100).toFixed(2)+' GST = $'+(gross/100).toFixed(2)+'. Job invoice history, payments and legal continuation pages were validated and are not additional PO charges.');
    return[{...mk(description,quantity,unitCents/100,'EA'),amount:net/100,gstAmount:gst/100,grossAmount:gross/100,tax:'GST Applied',gstCalculated:false,supplierRef:reference,documentMetadata,check:'check'}];
  }

  function parseAisInvoice(all) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Advanced Industrial(?: Services Pty Ltd)?$/i.test(clean(i.s))||/^info@aisgroup\.au$/i.test(clean(i.s))))return null;
    if(!all.some(i=>/^TAX INVOICE\b|^INVOICE DATE$|^INVOICE NO\./i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Advanced Industrial Services invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const rows=items=>{const out=[];for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=out.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});}out.forEach(row=>row.t.sort((a,b)=>a.x-b.x));return out;};
    const text=row=>clean(row.t.map(i=>i.s).join(' ')),used=new Set();
    const chargeClaim=s=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price)(?=\b|\d)/i.test(s);
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
    const money=s=>{s=clean(s);if(!/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail('a printed cent amount is invalid');const v=num(s);if(!(v>=0&&v<=1e8))fail('a printed amount is outside the supported range');return Math.round(v*100);};
    const date=(s,label)=>{const m=clean(s).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(!m)fail(label+' is invalid');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()+1!==+m[2]||d.getUTCDate()!==+m[1])fail(label+' is invalid');return m[3]+'-'+m[2]+'-'+m[1];};
    const firstCount=one(all.filter(i=>i.page===1&&/^Page \d+\/\d+$/i.test(clean(i.s))),'first page count'),countMatch=clean(firstCount.s).match(/^Page 1\/([12])$/i);
    if(!countMatch)fail('only a complete one- or two-page invoice is supported');
    const pageCount=Number(countMatch[1]),pages=Array.from({length:pageCount},(_,n)=>n+1);
    if(new Set(all.map(i=>i.page)).size!==pageCount||all.some(i=>!pages.includes(i.page)))fail('the declared invoice page set is incomplete');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs manual review');
    const headers=[];
    for(const page of pages){
      const input=all.filter(i=>i.page===page);
      const supplier=find(input,/^Advanced Industrial$/i,'supplier name'),suffix=find(input,/^Services Pty Ltd$/i,'supplier name continuation');
      if(supplier.y<=suffix.y||supplier.y-suffix.y>20||Math.abs(supplier.x-suffix.x)>2)fail('supplier name layout changed');
      const abn=find(input,/^ABN\b/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='81666522416')fail('supplier ABN changed');
      find(input,/^info@aisgroup\.au$/i,'supplier email');
      const title=find(input,/^TAX INVOICE\b/i,'tax invoice title'),match=clean(title.s).match(/^TAX INVOICE NO\.\s+(\d+)$/i);
      if(!match)fail('invoice number is incomplete');used.add(title);
      const heads={due:find(input,/^PLEASE PAY BY$/i,'due date heading'),amount:find(input,/^AMOUNT$/i,'header amount heading'),date:find(input,/^INVOICE DATE$/i,'invoice date heading')};
      if(!(supplier.y>heads.due.y&&heads.due.y>title.y)||Math.abs(heads.due.y-heads.amount.y)>2||Math.abs(heads.due.y-heads.date.y)>2||!(heads.due.x<heads.amount.x&&heads.amount.x<heads.date.x))fail('invoice title fields changed');
      const values={};
      for(const [key,h] of Object.entries(heads)){
        const value=one(input.filter(i=>i.y<h.y-3&&i.y>h.y-30&&Math.abs(i.x+i.w/2-h.x-h.w/2)<4),key+' header value');
        values[key]=key==='amount'?money(value.s):date(value.s,key==='date'?'invoice date':'due date');used.add(value);
      }
      if(values.due<values.date)fail('the due date precedes the invoice date');
      const count=find(input,/^Page \d+\/\d+$/i,'page count');if(clean(count.s)!=='Page '+page+'/'+pageCount)fail('page counts are incomplete or inconsistent');used.add(count);
      headers.push({...values,reference:match[1],title});
    }
    const h=headers[0];if(headers.some(v=>v.reference!==h.reference||v.date!==h.date||v.due!==h.due||v.amount!==h.amount))fail('invoice identity, dates or amount differ between pages');
    const first=all.filter(i=>i.page===1),last=all.filter(i=>i.page===pageCount),section=find(first,/^(?:Fabrication - Engineering Project|Engineering Maintenance)$/i,'supported engineering section'),part=find(first,/^Part #$/i,'part heading'),item=find(first,/^Item$/i,'item heading'),quantity=find(first,/^Quantity$/i,'quantity heading');
    if(!(h.title.y>section.y&&section.y>item.y)||Math.abs(part.y-item.y)>2||Math.abs(item.y-quantity.y)>2||!(part.x<item.x&&item.x<quantity.x))fail('engineering sections or item columns changed');
    [section,part,item,quantity].forEach(i=>used.add(i));
    const maintenance=/^Engineering Maintenance$/i.test(clean(section.s));
    const descriptionHead=maintenance?find(first,/^Description$/i,'maintenance description heading'):null;
    if(maintenance&&!(h.title.y>descriptionHead.y&&descriptionHead.y>section.y))fail('maintenance description section changed');
    if(descriptionHead)used.add(descriptionHead);
    const scopeTop=maintenance?descriptionHead:section;
    const tableTotal=find(first,/^Total$/i,'item table total'),incl=find(first,/^Incl\. GST of$/i,'item table GST heading');
    if(!(item.y>tableTotal.y&&tableTotal.y>incl.y))fail('item table totals changed');
    const tableItems=first.filter(i=>i.y<item.y-2&&i.y>tableTotal.y+2),tableRows=rows(tableItems),printed=[];
    const partCodePattern=/^[A-Z][A-Z0-9._/-]{1,40}$/i;
    const codeCells=row=>row.t.filter(i=>i.x>=section.x-3&&i.x<=part.x+10);
    // Coded welding maintenance has a plain Description instead of signed
    // work notes. Its part column identifies this separate supported layout.
    const codedMaintenance=maintenance&&tableRows.some(row=>row.t.some(i=>/^Welding Consumables$/i.test(clean(i.s)))&&codeCells(row).length===1&&partCodePattern.test(clean(codeCells(row)[0].s)));
    const noteHeads=first.filter(i=>i.y<scopeTop.y&&i.y>(maintenance?section.y:item.y)&&/ - Work notes$/i.test(clean(i.s)));
    const workHead=noteHeads.length||!codedMaintenance?one(noteHeads,'work-note heading'):null;
    const unpricedMoney=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b/.test(s)||isNum(s)||chargeClaim(s)&&/\d/.test(s);
    if(workHead){
      const workMatch=clean(workHead.s).match(/^(.+?) \((\d{2}\/\d{2}\/\d{4})\) - Work notes$/i);if(!workMatch||unpricedMoney(clean(workHead.s)))fail('work-note author or date is incomplete or financial');date(workMatch[2],'work-note date');used.add(workHead);
    }
    const scope=[];
    if(!maintenance){
      const scopeItems=first.filter(i=>i.y<section.y-2&&i.y>workHead.y+2),scopeRows=rows(scopeItems);scope.push(...scopeRows.map(text));
      if(scopeItems.some(i=>Math.abs(i.x-section.x)>3||/\$/.test(i.s)))fail('fabrication scope contains an unpriced section or amount');
      const fabrication=scope[0]?.match(/^Fabrication of (\d+(?:\.\d+)?) off (\d+(?:\.\d+)?)mm stainless steel down pipes\.$/i);
      if(!fabrication||![fabrication[1],fabrication[2]].every(s=>Number(s)>0&&Number(s)<=1e6))fail('fabrication count or dimensions are invalid');
      const supplied=scope.filter(s=>/^-Customer is to supply the \d+(?:\.\d+)?mm stainless steel tube\.$/i.test(s));
      if(supplied.length!==1||Number(supplied[0].match(/(\d+(?:\.\d+)?)mm/i)[1])!==Number(fabrication[2]))fail('customer-supplied tube scope is missing or inconsistent');
      const tasks=[/^-A\.I\.S will measure and cut to angle supplied for the down chute\.$/i,/^-Set out pipe and weld\.$/i,/^-Clean welded area\.$/i];
      if(scope.length!==5||tasks.some(re=>scope.filter(s=>re.test(s)).length!==1))fail('fabrication scope has an unsupported or missing work row');scopeItems.forEach(i=>used.add(i));
    }
    const workItems=first.filter(i=>i.y<(workHead||descriptionHead).y-2&&i.y>(maintenance?section.y:item.y)+2),workRows=rows(workItems);
    if(!workRows.length||workItems.some(i=>Math.abs(i.x-section.x)>3||unpricedMoney(i.s)))fail('work notes or the maintenance description are missing or contain an unpriced amount');
    const workText=workRows.map(text).join(' ');workItems.forEach(i=>used.add(i));
    if(tableRows.length!==2)fail('the unpriced item table must contain exactly two supported rows');
    const expected=new Set(['consumables','engineering standard rate']);
    for(const row of tableRows){
      const labelItems=row.t.filter(i=>i.x>part.x+10&&i.x<quantity.x-10),valueItems=row.t.filter(i=>i.x>=quantity.x-10),label=clean(one(labelItems,'item description').s),value=clean(one(valueItems,'printed item quantity').s);
      const codes=codeCells(row),welding=/^Welding Consumables$/i.test(label),key=welding?'consumables':label.toLowerCase();
      if(codes.length!==(welding?1:0)||row.t.length!==2+codes.length||!expected.delete(key))fail('an unknown or duplicated unpriced item needs review');
      if(codes.some(i=>!partCodePattern.test(clean(i.s))||i.x+i.w>=labelItems[0].x-2))fail('an unpriced item part code is invalid or overlaps its description');
      const quantityMatch=value.match(/^(\d+(?:,\d{3})*)\.\d{2}(?:\s+(hrs))?$/i),v=num(value.replace(/\s+hrs$/i,''));
      if(!quantityMatch||!(v>0&&v<=1e6)||(/engineering/i.test(label)!==!!quantityMatch[2]))fail('an unpriced item quantity or its hours unit is invalid');
      printed.push((codes.length?clean(codes[0].s)+' ':'')+label+' '+value);row.t.forEach(i=>used.add(i));
    }
    if(expected.size)fail('a required unpriced item is missing');
    const valueFor=(head,label)=>{
      const value=one(first.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+2),label);used.add(head);used.add(value);return money(value.s);
    };
    const repeatedTotal=valueFor(tableTotal,'item table total amount'),repeatedGst=valueFor(incl,'item table GST amount');
    const labels=['Labour','Materials','Sub-Total ex GST','GST','Total inc GST','Amount Applied','Balance Due'],summaryHeads=labels.map(label=>one(first.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),label+' summary heading'));
    if(summaryHeads.some((v,n,a)=>n&&v.y>=a[n-1].y)||incl.y<=summaryHeads[0].y)fail('financial summary order changed');
    const values=summaryHeads.map((head,n)=>valueFor(head,labels[n]+' summary amount')),[labour,materials,net,gst,total,applied,balance]=values;
    if(labour<=0||materials<=0||labour+materials!==net||net+gst!==total||applied+balance!==total||h.amount!==total||repeatedTotal!==total||repeatedGst!==gst)fail('category charges, repeated totals or balance do not reconcile');
    const taxes=[labour,materials].map(v=>Math.round(v/10));if(taxes[0]+taxes[1]!==gst)fail('category GST does not reconcile to printed GST');
    const certItems=first.filter(i=>i.y<incl.y-2&&i.y>summaryHeads[0].y+2),cert=rows(certItems).map(text).join(' ');
    if(!/^For electrical installations, this certifies that the electrical installation, to the extent it is affected by the electrical work, has been tested to ensure that it is electrically safe and is in accordance with the requirements of the wiring rules and any other standard applying under the Electrical Safety Regulation 2013 to the electrical installation\. For electrical equipment, this certifies that the electrical equipment, to the extent it is affected by the electrical work, is electrically safe\.$/i.test(cert))fail('the certification section is missing or changed');certItems.forEach(i=>used.add(i));
    const jobHead=find(first,/^Job No\.:$/i,'supplier job heading'),jobValue=one(first.filter(i=>Math.abs(i.y-jobHead.y)<2&&i.x>jobHead.x+jobHead.w+5),'supplier job number');
    if(!/^\d+$/.test(clean(jobValue.s)))fail('supplier job number is invalid');used.add(jobValue);
    const orderHead=find(first,/^Order No\.:$/i,'supplier order heading');if(first.some(i=>Math.abs(i.y-orderHead.y)<2&&i.x>orderHead.x+orderHead.w+5))fail('a populated supplier order number needs review');
    if(first.some(i=>i.y<scopeTop.y+2&&i.y>summaryHeads[6].y-2&&!used.has(i)))fail('an unassigned scope, item or financial token needs review');
    const pay=find(last,/^How To Pay$/i,'payment section heading'),payInvoice=find(last,/^INVOICE NO\./i,'payment invoice number'),payMatch=clean(payInvoice.s).match(/^INVOICE NO\.\s+(\d+)$/i);
    if(!payMatch||payMatch[1]!==h.reference||Math.abs(pay.y-payInvoice.y)>3||pay.y>=(pageCount===1?summaryHeads[6].y:headers[pageCount-1].title.y)-2)fail('payment invoice number or heading changed');used.add(payInvoice);used.add(pay);
    const dueHead=find(last,/^DUE DATE:$/i,'payment due date heading'),amountHead=find(last,/^AMOUNT DUE:$/i,'payment amount due heading');
    if(Math.abs(dueHead.y-amountHead.y)>2||dueHead.y>=pay.y)fail('payment due fields changed');
    const dueValue=one(last.filter(i=>Math.abs(i.y-dueHead.y)<2&&i.x>dueHead.x+dueHead.w+2&&i.x<amountHead.x-2),'payment due date'),amountValue=one(last.filter(i=>Math.abs(i.y-amountHead.y)<2&&i.x>amountHead.x+amountHead.w+2),'payment amount due');
    if(date(dueValue.s,'payment due date')!==h.due||money(amountValue.s)!==balance)fail('payment due date or balance differs from the invoice');[dueHead,amountHead,dueValue,amountValue].forEach(i=>used.add(i));
    const direct=find(last,/^Direct Deposit$/i,'payment method heading');if(direct.y>=dueHead.y)fail('payment method position changed');used.add(direct);
    const bankHeads=['Bank','Acc. Name','BSB','Acc. No.'].map(label=>one(last.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),'payment '+label+' heading'));
    bankHeads.forEach((head,n)=>{if(head.y>=direct.y||n&&head.y>=bankHeads[n-1].y)fail('payment bank fields changed');const v=one(last.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+2),'payment bank value');if(!clean(v.s)||/\$/.test(v.s))fail('payment bank value is invalid');if(n>=2&&!/^\d+$/.test(clean(v.s)))fail('payment bank reference is invalid');used.add(head);used.add(v);});
    if(last.some(i=>i.y<(pageCount===1?summaryHeads[6].y:headers[pageCount-1].title.y)-2&&i.y>10&&!used.has(i)))fail('an unassigned payment-page item needs review');
    if(all.some(i=>(/\$|\b\d[\d,]*\.\d+\b/.test(clean(i.s))||isNum(i.s))&&!used.has(i)))fail('an unassigned financial amount needs review');
    for(const row of rows(all.filter(i=>!used.has(i))))if(row.t.some(i=>chargeClaim(i.s))&&row.t.some(i=>/\d/.test(i.s)))fail('an unassigned financial charge needs review');
    const documentMetadata={supplier:'Advanced Industrial Services Pty Ltd',supplierAbn:'81666522416',invoiceNumber:h.reference,date:h.date,dueDate:h.due,documentType:'Tax Invoice',supplierJobNumber:clean(jobValue.s)};
    const detail=clean(section.s)+(scope.length?': '+scope.join(' '):'')+' | '+(workHead?clean(workHead.s):'Description')+': '+workText+' | Printed item quantities (no unit prices printed): '+printed.join('; ')+'.';
    const out=[['Labour',labour,taxes[0]],['Materials',materials,taxes[1]]].map(([category,netCents,gstCents])=>({...mk(category+' (invoiced category total, lump sum) - '+detail,1,netCents/100,'EA'),amount:netCents/100,gstAmount:gstCents/100,grossAmount:(netCents+gstCents)/100,tax:'GST Applied',gstCalculated:true,supplierRef:h.reference,documentMetadata,check:'check'}));
    log('Read Advanced Industrial Services invoice: 2 lump-sum category charges; $'+(net/100).toFixed(2)+' ex GST + $'+(gst/100).toFixed(2)+' GST = $'+(total/100).toFixed(2)+'. Printed unpriced quantities, hours and work descriptions retained. Payment amounts and repeated summaries counted once.');
    return out;
  }


  function parseAisQuote(all) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Advanced Industrial(?: Services Pty Ltd)?$/i.test(clean(i.s))||/^info@aisgroup\.au$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Advanced Industrial Services quote: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label);
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page quote is supported');
    const pageCount=find(/^Page 1\/1$/i,'page count');
    const supplier=find(/^Advanced Industrial$/i,'supplier name'),suffix=find(/^Services Pty Ltd$/i,'supplier name continuation');
    if(supplier.y<=suffix.y||supplier.y-suffix.y>20||Math.abs(supplier.x-suffix.x)>2)fail('supplier name layout changed');
    const abn=find(/^ABN\b/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='81666522416')fail('supplier ABN changed');
    find(/^info@aisgroup\.au$/i,'supplier email');
    const title=find(/^CUSTOMER QUOTATION NO\./i,'quotation title'),titleMatch=clean(title.s).match(/^CUSTOMER QUOTATION NO\.\s+(\d+)$/i);
    if(!titleMatch)fail('quotation number is incomplete');
    const reference=titleMatch[1],quoteHead=find(/^Quote No:$/i,'quote number label');
    const quoteValue=one(all.filter(i=>Math.abs(i.y-quoteHead.y)<2&&i.x>quoteHead.x+quoteHead.w+1),'quote number');
    if(!/^\d+$/.test(clean(quoteValue.s))||clean(quoteValue.s)!==reference)fail('printed quote numbers disagree');
    const sales=find(/^Salesperson:$/i,'last quote header'),section=find(/^Fabrication - Engineering Project$/i,'fabrication section'),item=find(/^Item$/i,'item heading'),quantity=find(/^Quantity$/i,'quantity heading');
    if(!(title.y>sales.y&&sales.y>section.y&&section.y>item.y&&Math.abs(item.y-quantity.y)<2&&item.x<quantity.x))fail('quote sections or table columns changed');
    const rows=items=>{
      const out=[];
      for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){
        const row=out.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});
      }
      for(const row of out)row.t.sort((a,b)=>a.x-b.x);
      return out;
    };
    const used=new Set([section,item,quantity]);
    const scopeItems=all.filter(i=>i.y<section.y-2&&i.y>item.y+2),scopeRows=rows(scopeItems);
    if(scopeItems.some(i=>i.x<section.x-3||i.x>section.x+4||/\$/.test(i.s)))fail('the fabrication scope is incomplete or contains an unpriced section');
    const scope=scopeRows.map(row=>clean(row.t.map(i=>i.s).join(' ')));
    const fabrication=scope[0]?.match(/^Fabrication of (\d+(?:\.\d+)?) off (\d+(?:\.\d+)?)mm stainless steel down pipes\.$/i);
    if(!fabrication||![fabrication[1],fabrication[2]].every(s=>Number(s)>0&&Number(s)<=1e6))fail('the fabrication count or dimensions are invalid');
    const customer=scope.filter(s=>/^-Customer is to supply the \d+(?:\.\d+)?mm stainless steel tube\.$/i.test(s));
    if(customer.length!==1)fail('customer-supplied tube scope is missing or duplicated');
    if(Number(customer[0].match(/(\d+(?:\.\d+)?)mm/i)[1])!==Number(fabrication[2]))fail('the fabrication and customer-supplied tube dimensions disagree');
    const work=[/^-A\.I\.S will measure and cut to angle supplied for the down chute\.$/i,/^-Set out pipe and weld\.$/i,/^-Clean welded area\.$/i];
    if(scope.length!==5||work.some(re=>scope.filter(s=>re.test(s)).length!==1))fail('the fabrication scope has an unsupported or missing work row');
    scopeItems.forEach(i=>used.add(i));
    const subtotal=one(all.filter(i=>i.y<item.y&&/^Sub-Total ex GST$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y).slice(0,1),'item subtotal');
    const table=all.filter(i=>i.y<item.y-2&&i.y>subtotal.y+2),tableRows=rows(table),quoted=[];
    if(tableRows.length!==2)fail('the unpriced Item / Quantity table must contain exactly the two supported rows');
    const expectedItems=new Set(['consumables','engineering standard rate']);
    for(const row of tableRows){
      const detail=row.t.filter(i=>i.x<quantity.x-10),values=row.t.filter(i=>i.x>=quantity.x-10),label=clean(detail.map(i=>i.s).join(' '));
      const printed=clean(one(values,'quoted item quantity').s);
      if(detail.length!==1||Math.abs(detail[0].x-section.x)>3||!expectedItems.delete(label.toLowerCase()))fail('an unknown or duplicated unpriced item needs review');
      if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(printed)||!(num(printed)>0&&num(printed)<=1e6))fail('a quoted item quantity is invalid');
      quoted.push(label+' '+printed);row.t.forEach(i=>used.add(i));
    }
    if(expectedItems.size)fail('a required quoted item is missing');
    // The line, section and document summaries repeat the same charges. Verify
    // every level, then import the Labour / Materials categories only once.
    const moneyPattern=/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
    const financial=all.filter(i=>i.y<subtotal.y+2&&i.x>section.x+320),financialRows=rows(financial);
    const labels=['Sub-Total ex GST','GST','Total inc GST','Labour','Materials','Section Sub-Total ex GST','GST','Section Total inc GST','Labour','Materials','Sub-Total ex GST','GST','Total inc GST'];
    if(financialRows.length!==labels.length)fail('a financial summary row is missing, duplicated or unsupported');
    const values=[];
    for(let n=0;n<labels.length;n++){
      const row=financialRows[n],left=row.t.filter(i=>i.x<quantity.x-10),right=row.t.filter(i=>i.x>=quantity.x-10),label=clean(left.map(i=>i.s).join(' ')),amount=clean(right.map(i=>i.s).join(''));
      if(label.toLowerCase()!==labels[n].toLowerCase()||!right.length||!moneyPattern.test(amount))fail('a financial label or printed cent amount is invalid');
      const value=num(amount);if(!(value>=0&&value<=1e8))fail('a financial amount is outside the supported range');
      values.push(Math.round(value*100));row.t.forEach(i=>used.add(i));
    }
    const [net,gst,gross,labour,materials]=values;
    if(net<=0||labour<=0||materials<=0||labour+materials!==net||net+gst!==gross)fail('the category charges and printed totals do not reconcile');
    if(values[5]!==net||values[6]!==gst||values[7]!==gross||values[8]!==labour||values[9]!==materials||values[10]!==net||values[11]!==gst||values[12]!==gross)fail('repeated category or financial summaries disagree');
    const taxes=[labour,materials].map(value=>Math.round(value/10));
    if(taxes[0]+taxes[1]!==gst)fail('category GST does not reconcile to the printed GST');
    const footerLeft=all.filter(i=>i.y<financialRows[7].y-2&&i.y>financialRows[12].y+2&&i.x<section.x+320);
    if(footerLeft.length!==2||!footerLeft.some(i=>clean(i.s)==='[projectType]')||!footerLeft.some(i=>/^Thank you\.$/i.test(clean(i.s))))fail('the document footer has an unsupported section');
    footerLeft.forEach(i=>used.add(i));
    if(all.some(i=>i.y<sales.y-5&&i.y>pageCount.y+2&&!used.has(i)))fail('an unassigned scope, table or financial token needs review');
    if(all.some(i=>(/\$/.test(i.s)||i.y<sales.y-5&&isNum(i.s))&&!used.has(i)))fail('an unassigned financial amount needs review');
    const documentMetadata={supplier:'Advanced Industrial Services Pty Ltd',supplierAbn:'81666522416',quoteNumber:reference,documentType:'Quotation'};
    const detail=clean(section.s)+': '+scope.join(' ')+' | Quoted item quantities (no unit prices printed): '+quoted.join('; ')+'.';
    const out=[['Labour',labour,taxes[0]],['Materials',materials,taxes[1]]].map(([category,netCents,gstCents])=>({...mk(category+' (quoted category total, lump sum) - '+detail,1,netCents/100,'EA'),amount:netCents/100,gstAmount:gstCents/100,grossAmount:(netCents+gstCents)/100,tax:'GST Applied',supplierRef:reference,check:'check',documentMetadata}));
    log('Read Advanced Industrial Services quote: 2 lump-sum category charges; $'+(net/100).toFixed(2)+' ex GST + $'+(gst/100).toFixed(2)+' GST = $'+(gross/100).toFixed(2)+'. Quoted item quantities and full fabrication scope retained; repeated summaries counted once. No date inferred.');
    return out;
  }

  // A cropped accounting-screen estimate: column geometry and printed line
  // tax establish the charges; missing supplier identity/reference stay missing.
  function multicamEstimateLayout(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim(),rows=rowsOf(all),text=r=>clean(r.t.map(i=>i.s).join(' '));
    const brand=rows.some(r=>/\bMulticam\b/i.test(text(r))),estimate=all.some(i=>/^Estimate$/i.test(clean(i.s))),each=all.some(i=>/^[S$]EACH$/i.test(clean(i.s))),totalTax=rows.some(r=>/\bTotal Tax\b/i.test(text(r)));
    if(!brand||!(estimate||each&&totalTax))return null;
    const fail=why=>{throw Error('Could not read the Multicam screen estimate: '+why+'. Review the screenshot before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only one complete screenshot page is supported');
    one(all.filter(i=>/^Estimate$/i.test(clean(i.s))),'Estimate document label');
    const desc=one(all.filter(i=>/^DESCRIPTION$/i.test(clean(i.s))),'description heading'),item=one(all.filter(i=>/^ITEM$/i.test(clean(i.s))&&Math.abs(i.y-desc.y)<3),'item heading'),price=one(all.filter(i=>/^[S$]EACH$/i.test(clean(i.s))&&Math.abs(i.y-desc.y)<3),'unit price heading');
    const amount=one(all.filter(i=>/^TOTAL$/i.test(clean(i.s))&&Math.abs(i.y-desc.y)<3),'extended amount heading');
    if(!(item.x<desc.x&&desc.x<price.x&&price.x<amount.x))fail('item table headings changed');
    const scale=(amount.x-price.x)/188.3333333333333;if(!(scale>.5&&scale<2))fail('item table scale is unsupported');
    const note=one(rows.filter(r=>/^To be collected, please advise if the order needs to be shipped via courier$/i.test(text(r))),'unpriced collection note');
    const taxRow=one(rows.filter(r=>r.y<note.y&&/\bTotal Tax\b/i.test(text(r))),'total tax row'),grossRow=one(rows.filter(r=>r.y<taxRow.y&&/^Total\s+[$§]/i.test(text(r))),'grand total row');
    const qtyLeft=price.x-65*scale,qtyRight=price.x-10*scale,descLeft=desc.x-4*scale,top=Math.min(item.y,desc.y,price.y,amount.y)-4*scale,bottom=note.y+3*scale;
    if(!(top>bottom&&bottom>taxRow.y&&taxRow.y>grossRow.y))fail('table or summary sections overlap');
    const body=all.filter(i=>i.y<top&&i.y>bottom),cent=i=>/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)),clusters=[];
    for(const i of body.filter(i=>i.x>price.x&&cent(i)).sort((a,b)=>(a.x+a.w)-(b.x+b.w))){const edge=i.x+i.w;let c=clusters.find(c=>Math.abs(c.edge-edge)<2*scale);if(!c){c={edge,items:[]};clusters.push(c);}c.items.push(i);}
    if(clusters.length!==3)fail('unit price, GST and amount columns are missing or ambiguous');
    const [prices,taxes,amounts]=clusters;
    if(!(prices.edge<taxes.edge&&taxes.edge<amounts.edge)||amounts.items.length<1||amounts.items.length>100)fail('numeric table columns changed');
    const anchors=[...amounts.items].sort((a,b)=>b.y-a.y);
    return{all,clean,rows,text,fail,one,scale,item,desc,price,amount,note,taxRow,grossRow,qtyLeft,qtyRight,descLeft,top,bottom,body,prices,taxes,amounts,anchors};
  }

  async function refineMulticamEstimateOcr(worker,canvas,first,page,scale,height) {
    const layout=multicamEstimateLayout(first);if(!layout)return null;
    const {fail,one}=layout,convert=data=>ocrWordsToItems(data,page,scale,height);
    const rectangle=(x,y,w,h)=>({left:Math.max(0,Math.floor(x*scale)),top:Math.max(0,Math.floor((height-y)*scale)),width:Math.ceil(w*scale),height:Math.ceil(h*scale)});
    const inside=(i,r)=>i.x>=r.x&&i.x<r.x+r.w&&i.y<r.y&&i.y>r.y-r.h;
    let out=[...first];
    try{
      log('OCR: checking the screen estimate quantities and grand total in bounded image areas.');
      const q={x:Math.round(layout.qtyLeft+layout.scale),y:layout.item.y-4*layout.scale,w:layout.qtyRight-layout.qtyLeft-5*layout.scale,h:layout.item.y-4*layout.scale-layout.anchors[layout.anchors.length-1].y+17*layout.scale};
      await worker.setParameters({tessedit_pageseg_mode:'6'});let result=await worker.recognize(canvas,{rectangle:rectangle(q.x,q.y,q.w,q.h)}),quantities=convert(result.data).filter(i=>inside(i,q));
      if(quantities.length!==layout.anchors.length||quantities.some(i=>!/^\d+(?:\.\d+)?$/.test(i.s)))fail('the quantity crop did not read one printed quantity for every charge');
      for(const anchor of layout.anchors)one(quantities.filter(i=>Math.abs(i.y-anchor.y)<3*layout.scale),'cropped item quantity');
      out=out.filter(i=>!inside(i,q)).concat(quantities);
      const oldTotal=one(layout.grossRow.t.filter(i=>i.x>layout.amount.x&&/\d/.test(i.s)),'grand total amount'),g={x:oldTotal.x-8*layout.scale,y:layout.grossRow.y+12*layout.scale,w:oldTotal.w+20*layout.scale,h:25*layout.scale};
      await worker.setParameters({tessedit_pageseg_mode:'7'});result=await worker.recognize(canvas,{rectangle:rectangle(g.x,g.y,g.w,g.h)});const totals=convert(result.data).filter(i=>inside(i,g));
      if(totals.length!==1||!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(totals[0].s))fail('the grand total crop is unreadable');
      out=out.filter(i=>!inside(i,g)).concat(totals);
      // The screenshot's small cutter-diameter text may disappear in sparse
      // OCR. Read only that printed line at higher local contrast and size.
      for(let n=0;n<layout.anchors.length;n++){
        const anchor=layout.anchors[n],lower=n+1<layout.anchors.length?layout.anchors[n+1].y+3*layout.scale:layout.bottom,detail=first.filter(i=>i.x>=layout.descLeft&&i.x+i.w<layout.qtyLeft-3*layout.scale&&i.y<anchor.y+3*layout.scale&&i.y>lower).sort((a,b)=>b.y-a.y||a.x-b.x),text=detail.map(i=>i.s).join(' ');
        if(!/\bdia[,.]?\b/i.test(text)||/\b\d+(?:\.\d+)?mm\s+dia/i.test(text))continue;
        if(typeof document==='undefined'||!document.createElement)continue;
        const r={x:layout.descLeft,y:anchor.y+9*layout.scale,w:layout.qtyLeft-layout.descLeft-5*layout.scale,h:20*layout.scale},crop=document.createElement('canvas');
        try{
          const src=rectangle(r.x,r.y,r.w,r.h);crop.width=src.width*2;crop.height=src.height*2;const ctx=crop.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,crop.width,crop.height);ctx.imageSmoothingEnabled=true;ctx.drawImage(canvas,src.left,src.top,src.width,src.height,0,0,crop.width,crop.height);
          const pixels=ctx.getImageData(0,0,crop.width,crop.height);for(let k=0;k<pixels.data.length;k+=4){const gray=(pixels.data[k]+pixels.data[k+1]+pixels.data[k+2])/3,value=Math.max(0,Math.min(255,(gray-150)*2+150));pixels.data[k]=pixels.data[k+1]=pixels.data[k+2]=value;}ctx.putImageData(pixels,0,0);
          await worker.setParameters({tessedit_pageseg_mode:'7'});result=await worker.recognize(crop);const words=ocrWordsToItems(result.data,page,scale*2,0).map(i=>({...i,x:i.x+src.left/scale,y:height-src.top/scale+i.y}));
          const old=detail.filter(i=>/^mm$/i.test(i.s)),candidates=words.filter(i=>/^\d+(?:\.\d+)?mm$/i.test(i.s)&&old.some(o=>Math.abs(o.x-i.x)<5*layout.scale&&Math.abs(o.y-i.y)<4*layout.scale));
          if(old.length===1&&candidates.length===1){out=out.filter(i=>i!==old[0]);out.push({...candidates[0],y:old[0].y});log('OCR: recovered the cutter diameter from its printed description.');}
        }finally{crop.width=0;crop.height=0;}
      }
      return out;
    }finally{await worker.setParameters({tessedit_pageseg_mode:'11'});}
  }

  function parseMulticamEstimate(all) {
    const l=multicamEstimateLayout(all);if(!l)return null;
    const {clean,one,fail}=l,used=new Set(),money=(i,label)=>{if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a printed nonnegative cent amount');const value=num(i.s);if(!Number.isFinite(value)||value>1e8)fail(label+' is outside the supported range');return value;},out=[];
    for(let n=0;n<l.anchors.length;n++){
      const anchor=l.anchors[n],lower=n+1<l.anchors.length?l.anchors[n+1].y+3*l.scale:l.bottom,block=l.body.filter(i=>i.y<anchor.y+3*l.scale&&i.y>lower),aligned=block.filter(i=>Math.abs(i.y-anchor.y)<3*l.scale);
      const field=(items,label)=>{const value=one(items,label);used.add(value);return value;};
      const q=field(aligned.filter(i=>i.x>=l.qtyLeft&&i.x<l.qtyRight),'item quantity'),p=field(aligned.filter(i=>Math.abs(i.x+i.w-l.prices.edge)<2*l.scale),'unit price'),tax=field(aligned.filter(i=>Math.abs(i.x+i.w-l.taxes.edge)<2*l.scale),'line GST'),amount=field(aligned.filter(i=>Math.abs(i.x+i.w-l.amounts.edge)<2*l.scale),'line amount');
      if(!/^\d+(?:\.\d+)?$/.test(clean(q.s)))fail('an item quantity is unreadable');const quantity=num(q.s),unitCost=money(p,'unit price'),net=money(amount,'line amount'),gstAmount=money(tax,'line GST');
      if(!(quantity>0&&quantity<=1e6&&unitCost>0)||!cents(r2(quantity*unitCost),net)||!cents(r2(net*.1),gstAmount))fail('quantity, price, net amount and printed GST do not reconcile');
      const taxCode=field(aligned.filter(i=>i.x>l.prices.edge+2*l.scale&&i.x<(l.prices.edge+l.taxes.edge)/2&&/^[([|]*GST$/i.test(clean(i.s))),'GST tax code');
      const detail=block.filter(i=>i.x>=l.descLeft&&i.x+i.w<l.qtyLeft-3*l.scale).sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(detail.map(i=>i.s).join(' '));
      if(!description||!detail.some(i=>Math.abs(i.y-anchor.y)<3*l.scale)||detail.some(i=>/\$|\b\d[\d,]*\.\d+\b/.test(i.s)))fail('a product description is incomplete or contains an unsupported amount');detail.forEach(i=>used.add(i));
      const code=block.filter(i=>i.x<l.descLeft).sort((a,b)=>a.x-b.x);if(code.some(i=>/\$|\b\d[\d,]*\.\d+\b/.test(i.s)))fail('an item-code cell contains an unsupported financial amount');code.forEach(i=>used.add(i));
      let warning='Screenshot OCR: verify the product wording and choose the correct Measure; the unit is not shown. Item codes are truncated or unclear.';
      if(/\bVacuum Hose\b/i.test(description)&&!/\b\d+(?:\.\d+)?ID\s+x\s+\d+(?:\.\d+)?OD\b/i.test(description))warning+=' Verify the hose ID/OD dimensions against the PDF.';
      if(/\bdia[,.]?\b/i.test(description)&&!/\b\d+(?:\.\d+)?mm\s+dia/i.test(description))warning+=' Verify the cutter diameter against the PDF.';
      out.push({...mk(description,quantity,unitCost,''),amount:net,gstAmount,grossAmount:r2(net+gstAmount),tax:'GST Applied',sourceItemCode:clean(code.map(i=>i.s).join(' ')),ocrReviewNote:warning,check:'check',documentMetadata:{documentType:'Estimate'}});
    }
    if(l.body.some(i=>!used.has(i)))fail('an unassigned item-table token needs review');
    const footerAmount=(row,label)=>{const value=one(row.t.filter(i=>i.x>l.amount.x&&/\d/.test(i.s)),label);if(row.t.some(i=>i!==value&&(isNum(i.s)||/\$\s*[-+]?\d|\b\d[\d,]*\.\d+\b/.test(i.s))))fail('an additional amount is aligned with '+label);return money(value,label);},gst=footerAmount(l.taxRow,'total GST'),gross=footerAmount(l.grossRow,'grand total'),net=r2(out.reduce((s,i)=>s+i.amount,0)),lineGst=r2(out.reduce((s,i)=>s+i.gstAmount,0));
    if(!cents(gst,lineGst)||!cents(r2(net+lineGst),gross))fail('all printed line charges and GST do not reconcile to the screenshot totals');
    const allowed=new Set([...l.taxRow.t,...l.grossRow.t,...l.note.t]);
    for(const i of all)if(/\$|\b\d[\d,]*\.\d+\b/.test(i.s)&&!used.has(i)&&!allowed.has(i))fail('an additional header or footer amount needs review');
    log('Read screen estimate: '+out.length+' charge(s); $'+net.toFixed(2)+' ex GST + $'+lineGst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. Item codes and unit need review. No supplier reference or quote date is visible; enter the Supplier Ref manually.');
    return out;
  }

  function parseMulticamProForma(all) {
    if(!all.some(i=>/^Multicam Systems \(BRIS\) Pty Ltd$/i.test(i.s.trim())))return null;
    const fail=why=>{throw Error('Could not read the Multicam pro forma: '+why+'. Review the PDF before adding lines.');};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label);
    const moneyPattern=/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
    const money=(item,label)=>{if(!moneyPattern.test(clean(item.s)))fail(label+' must be a nonnegative printed amount with two decimals');return num(item.s);};
    if(new Set(all.map(i=>i.page)).size!==1)fail('multi-page pro formas need review');
    find(/^Pro Forma Invoice$/i,'pro forma heading');
    const abn=find(/^ABN:/i,'supplier ABN');
    if(abn.s.replace(/\D/g,'')!=='43102807572')fail('supplier ABN changed');
    const dateHead=find(/^DATE$/i,'invoice date heading'),invoiceHead=find(/^INVOICE No\.$/i,'invoice number heading');
    if(Math.abs(dateHead.y-invoiceHead.y)>2||dateHead.x>=invoiceHead.x)fail('invoice title fields changed');
    const below=(h,re,label)=>one(all.filter(i=>i.y<h.y-3&&i.y>h.y-35&&Math.abs(i.x+i.w/2-h.x-h.w/2)<25&&re.test(clean(i.s))),label).s;
    const reference=below(invoiceHead,/^\d+$/,'invoice number'),date=below(dateHead,/^\d{1,2}\/\d{1,2}\/\d{4}$/,'invoice date');
    const [day,month,year]=date.split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('invoice date is invalid');
    const itemHead=find(/^ITEM$/i,'item heading');
    const heading=(re,label)=>one(all.filter(i=>Math.abs(i.y-itemHead.y)<2&&re.test(clean(i.s))),label);
    const h={item:itemHead,description:heading(/^DESCRIPTION$/i,'description heading'),quantity:heading(/^QTY$/i,'quantity heading'),price:heading(/^\$EACH$/i,'unit price heading'),gst:heading(/^GST$/i,'line GST heading'),amount:heading(/^TOTAL \$$/i,'line total heading')};
    const fields=Object.keys(h);
    if(Object.values(h).some((i,n,a)=>n&&i.x<=a[n-1].x))fail('table columns changed');
    const footer={net:find(/^Subtotal$/i,'subtotal heading'),gst:find(/^Tax$/i,'tax total heading'),total:one(all.filter(i=>i.y<itemHead.y&&/^Total \$$/i.test(clean(i.s))),'invoice total heading')};
    if(!(itemHead.y>footer.net.y&&footer.net.y>footer.gst.y&&footer.gst.y>footer.total.y))fail('financial totals positions changed');
    const assignedMoney=new Set(),totals={};
    for(const [key,head] of Object.entries(footer)){
      const value=one(all.filter(i=>Math.abs(i.y-head.y)<2.1&&i.x>head.x+head.w&&isNum(i.s)),key+' total');
      totals[key]=money(value,key+' total');assignedMoney.add(value);
    }
    if(totals.net<=0||!cents(r2(totals.net+totals.gst),totals.total))fail('printed totals do not reconcile');
    // ITEM/DESCRIPTION headings are centred, while the actual cells are left
    // aligned. The quantity, price, line GST and amount columns stay separate.
    const limits=[0,itemHead.x+itemHead.w+10,h.quantity.x-4,h.price.x-4,h.gst.x-4,h.amount.x-4];
    const column=i=>{let n=0;while(n+1<limits.length&&i.x>=limits[n+1])n++;return fields[n];};
    const body=all.filter(i=>i.y<itemHead.y-3&&i.y>footer.net.y+3),assigned=new Set();
    const anchors=body.filter(i=>column(i)==='amount'&&isNum(i.s)).sort((a,b)=>b.y-a.y);
    if(!anchors.length)fail('no printed item amounts found');
    const out=[];
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],row=body.filter(i=>Math.abs(i.y-anchor.y)<2);
      const cell=(key,label)=>{const item=one(row.filter(i=>column(i)===key),label);assigned.add(item);return item;};
      const code=clean(cell('item','item code').s),quantity=num(cell('quantity','printed quantity').s),price=money(cell('price','unit price'),'unit price'),gstAmount=money(cell('gst','line GST'),'line GST'),amount=money(cell('amount','line total'),'line total');
      if(!code||!Number.isFinite(quantity)||quantity<=0||quantity>1e6||!cents(r2(quantity*price),amount))fail('quantity, unit price and line total do not reconcile');
      if(gstAmount!==0&&!cents(r2(amount*.1),gstAmount))fail('printed line GST does not match the extended charge');
      const lower=n+1<anchors.length?anchors[n+1].y+2:footer.net.y+3;
      const detail=body.filter(i=>column(i)==='description'&&i.y<anchor.y+2&&i.y>lower).sort((a,b)=>b.y-a.y||a.x-b.x);
      const description=clean(detail.map(i=>i.s).join(' '));
      if(!description||!row.some(i=>column(i)==='description'))fail('an item description is missing');
      detail.forEach(i=>assigned.add(i));
      out.push({...mk(code+' '+description,quantity,price,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:gstAmount===0?'No GST Applied':'GST Applied',supplierRef:reference,documentMetadata:{supplier:'Multicam Systems (BRIS) Pty Ltd',invoiceNumber:reference,documentType:'Pro Forma Invoice',date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')}});
    }
    if(body.some(i=>!assigned.has(i)))fail('an unassigned table cell needs review');
    if(all.some(i=>i.y<footer.net.y+3&&i.x>h.quantity.x&&(isNum(i.s)||/^(?:[+-]|\()?\s*\$/.test(clean(i.s)))&&!assignedMoney.has(i)))fail('an unassigned financial total needs review');
    if(!cents(r2(out.reduce((s,i)=>s+i.amount,0)),totals.net)||!cents(r2(out.reduce((s,i)=>s+i.gstAmount,0)),totals.gst))fail('item charges or line GST do not reconcile to printed totals');
    log('Read Multicam pro forma: '+out.length+' line(s); $'+totals.net.toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.total.toFixed(2)+'. Service checklist and wrapped product details retained; GST read per line.');
    return out;
  }

  function parseStageOneInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^StageOne Solutions Pty Ltd$/i.test(clean(i.s))||/^admin@stageonesolutions\.com\.au$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the StageOne Solutions invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label),right=i=>i.x+i.w,used=new Set();
    const money=(i,label,precision=2)=>{const re=precision===2?/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/:/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/;if(!re.test(clean(i.s)))fail(label+' must be a nonnegative printed amount with supported precision');const value=num(i.s);if(!Number.isFinite(value)||value>1e8)fail(label+' is outside the supported range');used.add(i);return value;};
    const date=(i,label)=>{const m=clean(i.s).match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/);if(!m)fail(label+' is unreadable');const month=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(m[2].toLowerCase()),day=+m[1],year=+m[3],d=new Date(Date.UTC(year,month,day));if(month<0||d.getUTCFullYear()!==year||d.getUTCMonth()!==month||d.getUTCDate()!==day)fail(label+' is invalid');used.add(i);return{time:d.getTime(),iso:year+'-'+String(month+1).padStart(2,'0')+'-'+String(day).padStart(2,'0')};};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page invoice is supported');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const title=find(all,/^Tax Invoice$/i,'tax invoice title'),supplier=find(all,/^StageOne Solutions Pty Ltd$/i,'supplier name');
    const descHead=find(all,/^Description$/i,'description column');
    const heading=(re,label)=>find(all.filter(i=>Math.abs(i.y-descHead.y)<2),re,label);
    const h={description:descHead,quantity:heading(/^Quantity$/i,'quantity column'),price:heading(/^Price$/i,'price column'),tax:heading(/^Tax$/i,'tax column'),amount:heading(/^Amount$/i,'amount column')};
    if(Object.values(h).some((i,n,a)=>n&&i.x<=right(a[n-1])))fail('the printed table columns overlap or changed order');
    const header=all.filter(i=>i.y>descHead.y+3),abnHead=one(header.filter(i=>/^ABN:$/i.test(clean(i.s))&&i.x>supplier.x-5),'supplier ABN heading');
    const abn=one(header.filter(i=>Math.abs(i.y-abnHead.y)<2&&i.x>right(abnHead)),'supplier ABN');
    if(clean(abn.s).replace(/\s/g,'')!=='92654111181')fail('supplier ABN changed');used.add(abn);
    find(header.filter(i=>i.x>supplier.x-50),/^admin@stageonesolutions\.com\.au$/i,'supplier email');
    const heads={due:find(header,/^Amount due$/i,'header amount due heading'),dueDate:find(header,/^Due date$/i,'due date heading'),date:find(header,/^Issue date$/i,'issue date heading'),invoice:find(header,/^Invoice number$/i,'invoice number heading'),reference:find(header,/^Reference$/i,'document reference heading')};
    if(!(title.y>supplier.y&&supplier.y>heads.invoice.y&&heads.invoice.y>descHead.y)||Object.values(heads).some((i,n,a)=>Math.abs(i.y-heads.invoice.y)>2||n&&i.x<=right(a[n-1])))fail('the invoice header positions changed');
    const below=(head,label)=>{const item=one(header.filter(i=>Math.abs(i.x-head.x)<3&&i.y<head.y-3&&i.y>head.y-30),label);used.add(item);return item;};
    const reference=clean(below(heads.invoice,'invoice number').s);if(!/^[A-Z0-9][A-Z0-9/-]{1,49}$/i.test(reference))fail('invoice number is invalid');
    const issued=date(below(heads.date,'issue date'),'issue date'),dueDate=date(below(heads.dueDate,'due date'),'due date');if(dueDate.time<issued.time)fail('due date precedes the issue date');
    const sourceReference=clean(below(heads.reference,'document reference').s),headerDue=money(below(heads.due,'header amount due'),'header amount due');
    const summaries={net:find(all,/^Subtotal$/i,'subtotal heading'),gst:find(all,/^Total GST 10%$/i,'GST summary heading'),total:find(all,/^Total$/i,'invoice total heading'),due:find(all.filter(i=>i.y<descHead.y),/^Amount due$/i,'footer amount due heading')},totals={};
    if(Object.values(summaries).some((i,n,a)=>i.y>=descHead.y-3||n&&i.y>=a[n-1].y))fail('financial summary order changed');
    for(const [key,head]of Object.entries(summaries)){
      const item=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3&&Math.abs(right(i)-right(h.amount))<3),key+' total');totals[key]=money(item,key+' total');used.add(head);
    }
    if(totals.net<=0||!cents(r2(totals.net+totals.gst),totals.total)||!cents(headerDue,totals.due)||totals.due>totals.total)fail('printed financial totals or amount due do not reconcile');
    const body=all.filter(i=>i.y<descHead.y-3&&i.y>summaries.net.y+3),keys=['quantity','price','tax','amount'];
    const column=i=>{if(i.x<h.quantity.x-6&&right(i)<h.quantity.x-4)return 'description';const matches=keys.filter(key=>Math.abs(right(i)-right(h[key]))<3);if(matches.length!==1)fail('an item cell is outside its printed column');return matches[0];};
    const numbered=body.filter(i=>column(i)==='description'&&/^\d+\.\d+\s+\S/.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[],seen=new Set();let section='',sectionNumber='',skipped=0,project='',contact='';
    if(!numbered.length)fail('no numbered service blocks found');
    // Project/contact identify the job described by this document. Neither is
    // the current Nexvia job or PO number, and neither is a billable line.
    for(const i of body.filter(i=>i.y>numbered[0].y+2)){
      if(column(i)!=='description')fail('a financial cell appears before its service heading');
      const m=clean(i.s).match(/^(Project|Contact):\s*(\S.*)$/i);if(!m)fail('an unsupported introductory service field needs review');
      if(m[1].toLowerCase()==='project'){if(project)fail('project context is duplicated');project=m[2];}else{if(contact)fail('contact context is duplicated');contact=m[2];}used.add(i);
    }
    for(let n=0;n<numbered.length;n++){
      const head=numbered[n],match=clean(head.s).match(/^(\d+)\.(\d+)\s+(\S.*)$/),id=match[1]+'.'+match[2];if(seen.has(id))fail('a numbered service heading is duplicated');seen.add(id);
      const lower=n+1<numbered.length?numbered[n+1].y+2:summaries.net.y+3,block=body.filter(i=>i.y<head.y+2&&i.y>lower),financial=Object.fromEntries(keys.map(key=>[key,block.filter(i=>column(i)===key)]));
      const details=block.filter(i=>column(i)==='description').sort((a,b)=>b.y-a.y||a.x-b.x);
      if(!details.includes(head)||details.some(i=>/[$€£¥]/.test(i.s)))fail('a service description is incomplete or contains an unsupported monetary amount');
      const description=clean(details.map(i=>i.s).join(' '));details.forEach(i=>used.add(i));
      if(+match[2]===0){if(Object.values(financial).some(a=>a.length))fail('an unpriced section heading contains financial values');section=description;sectionNumber=match[1];continue;}
      if(!section||sectionNumber!==match[1])fail('a service has no matching parent section');
      const cell=(key,optional=false)=>{const values=financial[key];if(optional&&!values.length)return null;return one(values,'service '+key);};
      const amountCell=cell('amount'),priceCell=cell('price'),q=cell('quantity',true),tax=cell('tax',true),amount=money(amountCell,'service extended amount'),unitCost=money(priceCell,'service unit price',4);
      if(Math.abs(amountCell.y-priceCell.y)>2)fail('service financial cells are not aligned');
      if(amount===0){if(q||tax)fail('a zero charge has an ambiguous quantity or tax treatment');skipped++;continue;}
      if(!q||!tax)fail('a charged service quantity or tax is missing');
      if(Math.max(q.y,tax.y,priceCell.y,amountCell.y)-Math.min(q.y,tax.y,priceCell.y,amountCell.y)>2)fail('service financial cells are not aligned');
      if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/.test(clean(q.s)))fail('service quantity is unreadable');const quantity=num(q.s);if(!(quantity>0&&quantity<=1e6)||unitCost<=0||!cents(r2(quantity*unitCost),amount))fail('service quantity times price does not match its amount');
      if(clean(tax.s)!=='10%')fail('service tax rate is missing or unsupported');used.add(q);used.add(tax);
      const gstAmount=r2(amount*.1);out.push({...mk(description,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:reference,documentMetadata:{supplier:'StageOne Solutions Pty Ltd',supplierAbn:'92654111181',invoiceNumber:reference,date:issued.iso,dueDate:dueDate.iso,documentType:'Tax Invoice',project:project||sourceReference,contact,sourceReference,serviceSection:section}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned service cell needs review');
    // Buyer ABN is source identity data, distinct from the supplier ABN.
    for(const head of header.filter(i=>/^ABN:$/i.test(clean(i.s))&&i!==abnHead)){
      const value=one(header.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)&&i.x<supplier.x),'buyer ABN');if(!/^\d{11}$/.test(clean(value.s).replace(/\s/g,'')))fail('buyer ABN is unreadable');used.add(value);
    }
    if(all.some(i=>!used.has(i)&&(isNum(i.s)||/[$€£¥]|^\d+(?:\.\d+)?%$/.test(clean(i.s)))))fail('an unassigned source amount, quantity or tax needs review');
    const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));if(!out.length||!cents(sum('amount'),totals.net)||!cents(sum('gstAmount'),totals.gst)||!cents(sum('grossAmount'),totals.total))fail('service charges or per-line GST do not reconcile to printed totals');
    log('Read StageOne Solutions: '+out.length+' charged service line(s); $'+totals.net.toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.total.toFixed(2)+'. Numbered service descriptions and wrapped supporting details retained; '+skipped+' uncharged service option(s) excluded.');
    return out;
  }

  function parseAusdirectRentalQuote(all, pricing=null) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    const claims=/^(?:E:\s*hire@ausdirecthire\.com\.au|WEB:\s*ausdirecthire\.com\.au|ABN:\s*38\s*688\s*217\s*727)$/i;
    if(!all.some(i=>claims.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Ausdirect Hire rental quote: '+why+'. Review the PDF before adding lines.');};
    const one=(list,label)=>{if(list.length!==1)fail(label+' is missing or duplicated');return list[0];};
    const used=new Set(),find=(list,re,label)=>{const i=one(list.filter(i=>re.test(clean(i.s))),label);used.add(i);return i;},right=i=>i.x+i.w;
    const stamp=(s,label)=>{const m=clean(s).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(!m)fail(label+' is unreadable');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()+1!==+m[2]||d.getUTCDate()!==+m[1])fail(label+' is invalid');return{time:d.getTime(),iso:m[3]+'-'+m[2]+'-'+m[1],day:d.getUTCDay()};};
    const money=(i,label)=>{if(!/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a nonnegative printed amount with two decimals');const n=num(i.s);if(!Number.isFinite(n)||n<=0||n>1e8)fail(label+' is outside the supported range');return n;};
    if(!all.length||all.some(i=>i.page!==1)||all.some(i=>![i.x,i.y,i.w].every(Number.isFinite)))fail('a complete single-page quote with positioned text is required');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    find(all,/^PAGE 1 of 1$/i,'page count');
    const title=find(all,/^Rental Quote$/i,'rental quote title'),quoteHead=find(all,/^Quote Details$/i,'quote details heading'),customerHead=find(all,/^Customer Details$/i,'customer details heading'),notesHead=find(all,/^Notes$/i,'notes heading');
    if(Math.abs(quoteHead.y-customerHead.y)>2||Math.abs(notesHead.y-quoteHead.y)>2||!(quoteHead.x<customerHead.x&&customerHead.x<notesHead.x&&title.y>quoteHead.y))fail('header sections changed');
    const supplierHeader=all.filter(i=>i.y>quoteHead.y+2);
    find(supplierHeader,/^E:\s*hire@ausdirecthire\.com\.au$/i,'supplier email');find(supplierHeader,/^WEB:\s*ausdirecthire\.com\.au$/i,'supplier website');find(supplierHeader,/^ABN:\s*38\s*688\s*217\s*727$/i,'supplier ABN');find(supplierHeader,/^PH:\s*\+?[\d ()-]{6,}$/i,'supplier phone');
    const quoteNumber=one(supplierHeader.filter(i=>i.y<title.y-3&&Math.abs(right(i)-right(title))<3&&/^\d+$/.test(clean(i.s))),'quote number');used.add(quoteNumber);const reference=clean(quoteNumber.s);
    const lineHead=find(all,/^Line$/i,'line heading'),band=all.filter(i=>Math.abs(i.y-lineHead.y)<2);
    const h={line:lineHead,description:find(band,/^Item Description$/i,'description heading'),qty:find(band,/^Qty$/i,'quantity heading'),from:find(band,/^Start Date$/i,'hire start heading'),to:find(band,/^Return Date$/i,'hire return heading'),price:find(band,/^Sales Price$/i,'sales price heading'),type:find(band,/^Charge Type$/i,'charge type heading'),daily:find(band,/^Daily Rate$/i,'daily rate heading'),weekly:find(band,/^Weekly Rate$/i,'weekly rate heading'),monthly:find(band,/^Monthly Rate$/i,'monthly rate heading')};
    const keys=Object.keys(h);if(keys.some((key,n)=>n&&h[key].x<=h[keys[n-1]].x)||lineHead.y>=quoteHead.y-3)fail('table columns changed');
    const header=all.filter(i=>i.y<quoteHead.y-3&&i.y>lineHead.y+3);
    const field=(re,label,customer=false)=>{const head=find(header.filter(i=>customer?i.x>=customerHead.x-2&&i.x<notesHead.x-4:i.x<customerHead.x-4),re,label+' heading'),value=one(header.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3&&i.x<(customer?notesHead.x-4:customerHead.x-4)),label);used.add(value);return clean(value.s);};
    const created=stamp(field(/^Created Date:$/i,'created date'),'created date'),expiry=stamp(field(/^Expiry Date:$/i,'expiry date'),'expiry date'),hireStart=stamp(field(/^Start Date:$/i,'quote start date'),'quote start date'),hireEnd=stamp(field(/^Return Date:$/i,'quote return date'),'quote return date');
    field(/^Branch Name:$/i,'branch name');field(/^Sales Rep:$/i,'sales representative');
    if(expiry.time<created.time||hireEnd.time<hireStart.time)fail('the quote date order is invalid');
    for(const [re,label]of [[/^Damage Waiver:$/i,'damage waiver'],[/^Environmental Levy:$/i,'environmental levy']])if(!/^\+?0(?:\.0+)?%$/.test(field(re,label)))fail('a nonzero '+label+' needs a confirmed calculation basis');
    const customer={};for(const [key,re]of Object.entries({name:/^Customer Name:$/i,abn:/^Customer ABN:$/i,billing:/^Billing Address:$/i,siteName:/^Site Name:$/i,siteAddress:/^Site Address:$/i,siteContact:/^Site Contact:$/i,phone:/^Contact Phone:$/i,paymentTerms:/^Payment Terms:$/i}))customer[key]=field(re,'customer '+key,true);
    if(!/^\d{11}$/.test(customer.abn.replace(/\s/g,''))||!/^[+\d ()-]{6,}$/.test(customer.phone))fail('customer contact identity is unreadable');
    const extra=find(all,/^Additional Charges:$/i,'conditional additional-charge heading');if(extra.y>=lineHead.y-3)fail('additional charges overlap the item table');
    const conditions=all.filter(i=>i.y<extra.y-3).sort((a,b)=>b.y-a.y||a.x-b.x),conditionPatterns=[/^Fuel: (\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}) \+ GST per litre for refuelling on return, if required\.$/i,/^Cleaning: (\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}) \+ GST per hour for cleaning on return, if required\.$/i,/^Replacement Harnesses: (\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}) \+ GST per harness, if replacement is required\.$/i];
    if(conditions.length!==conditionPatterns.length)fail('conditional charges are incomplete or contain an additional section');
    conditions.forEach((i,n)=>{const m=clean(i.s).match(conditionPatterns[n]);if(!m||i.x<extra.x||num(m[1])<=0||num(m[1])>1e8)fail('a conditional charge is changed or unsupported');used.add(i);});
    const body=all.filter(i=>i.y<lineHead.y-3&&i.y>extra.y+3),limits=keys.map(key=>h[key].x-4),column=i=>{if(i.x<limits[0])fail('an item lies before the line column');let n=0;while(n+1<limits.length&&i.x>=limits[n+1])n++;return keys[n];};
    const anchors=body.filter(i=>column(i)==='line').sort((a,b)=>b.y-a.y),draft=[],seen=new Set(),parents=[];let parent='',nextChild=0;
    if(!anchors.length)fail('no rental or service rows found');
    for(let n=0;n<anchors.length;n++){
      const head=anchors[n],id=clean(head.s);if(!/^[1-9]\d*(?:\.[1-9]\d*)?$/.test(id)||seen.has(id))fail('an item line identity is invalid or duplicated');seen.add(id);
      const lower=n+1<anchors.length?anchors[n+1].y+2:extra.y+3,block=body.filter(i=>i.y<head.y+2&&i.y>lower),cells=Object.fromEntries(keys.map(key=>[key,block.filter(i=>column(i)===key)]));
      const cell=(key,optional=false)=>{if(optional&&!cells[key].length)return null;const i=one(cells[key],'line '+id+' '+key);if(Math.abs(i.y-head.y)>2)fail('an item financial or date cell is misaligned');return i;};
      const desc=cells.description.sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(desc.map(i=>i.s).join(' '));if(!description||!desc.some(i=>Math.abs(i.y-head.y)<2)||desc.some(i=>/[$€£¥]|\b(?:fees?|charges?|costs?|prices?|discount|tax|GST)\D{0,20}\d/i.test(i.s)))fail('an item description is incomplete or contains an unsupported charge');
      const qty=cell('qty');if(!/^[1-9]\d*$/.test(clean(qty.s)))fail('an equipment/service quantity must be a positive integer');const quantity=num(qty.s);if(quantity>1e6)fail('an item quantity is outside the supported range');
      const from=cell('from',true),to=cell('to',true),price=cell('price',true),type=cell('type',true),daily=cell('daily',true),weekly=cell('weekly',true),monthly=cell('monthly',true);
      let unitCost,details='',kind,periodWeeks;
      if(!id.includes('.')){
        if(+id!==parents.length+1)fail('parent rental line numbers are missing or out of order');parents.push(id);parent=id;nextChild=1;
        if(!from||!to||price||!type||!daily||!weekly||monthly)fail('a rental date, charge type or reference rate is incomplete or mixed with unsupported pricing');
        const start=stamp(from.s,'item hire start date'),end=stamp(to.s,'item hire return date');
        const elapsedDays=(end.time-start.time)/86400000;
        periodWeeks=end.day===5?(elapsedDays+3)/7:end.day===0?(elapsedDays+1)/7:NaN;
        if(start.time!==hireStart.time||end.time!==hireEnd.time||start.day!==1||!Number.isSafeInteger(periodWeeks)||periodWeeks<1||clean(type.s)!=='5 Days (Mon-Fri)')fail('the rental period is not complete Monday-to-Friday working weeks ending on Friday or Sunday');
        money(daily,'daily reference rate');const weeklyRate=money(weekly,'weekly rate');unitCost=r2(weeklyRate*periodWeeks);kind='rental';
        details=' [hire '+start.iso+' to '+end.iso+'; user-confirmed '+(periodWeeks===1?'one quoted week':periodWeeks+' quoted weeks at '+clean(weekly.s)+' per week')+'; printed daily '+clean(daily.s)+'; weekly '+clean(weekly.s)+'; '+clean(type.s)+']';
      }else{
        const parts=id.split('.');if(!parent||parts[0]!==parent||+parts[1]!==nextChild++)fail('a transport service has no matching rental parent or its line numbers are incomplete');
        if(from||to||!price||type||daily||weekly||monthly||!/^(?:Delivery|Pick Up)$/i.test(description))fail('a transport service has mixed pricing columns or an unsupported description');
        unitCost=money(price,'transport sales price');kind='transport';
      }
      const amount=r2(quantity*unitCost);if(!Number.isFinite(amount)||amount<=0||amount>1e8)fail('an extended charge is outside the supported range');
      draft.push({description:'Line '+id+': '+description+details,quantity,unitCost,amount,sourceLine:id,kind,periodWeeks});block.forEach(i=>used.add(i));
    }
    if(body.some(i=>!used.has(i))||all.some(i=>!used.has(i)))fail('an unassigned source field, rate or charge needs review');
    // The source lists rates without rental extensions, a total, or GST for
    // the main charges. Only an explicit policy may turn them into PO prices.
    const approvedWeeks=pricing?.weeks===undefined?1:pricing.weeks;
    if(!pricing||pricing.basis!=='weekly'||pricing.tax!=='exclusive-gst'||!Number.isSafeInteger(approvedWeeks)||approvedWeeks<1||draft.some(i=>i.kind==='rental'&&i.periodWeeks!==approvedWeeks)){const error=new Error('Could not read the Ausdirect Hire rental quote: the weekly rental billing period and GST treatment have not been confirmed for these hire dates. Review the PDF before adding lines.');error.ausdirectPricingRequired=true;throw error;}
    const metadata={supplier:'Ausdirect Hire',supplierAbn:'38688217727',quoteNumber:reference,date:created.iso,expiryDate:expiry.iso,hireStart:hireStart.iso,hireEnd:hireEnd.iso,documentType:'Rental Quote',pricingBasis:'user-confirmed-weekly-ex-gst',...(approvedWeeks===1?{}:{confirmedWeeks:approvedWeeks}),siteName:customer.siteName,siteAddress:customer.siteAddress};
    const out=draft.map(i=>{const gstAmount=r2(i.amount*.1);return{...mk(i.description,i.quantity,i.unitCost,'EA'),amount:i.amount,gstAmount,grossAmount:r2(i.amount+gstAmount),tax:'GST Applied',gstCalculated:true,taxEvidence:'user-confirmed',supplierRef:reference,documentMetadata:{...metadata,sourceLine:i.sourceLine,chargeKind:i.kind}};});
    const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));log('Read Ausdirect Hire rental quote: '+out.length+' separate charge(s). Calculated from the user-confirmed weekly/ex-GST basis: $'+sum('amount').toFixed(2)+' ex GST + $'+sum('gstAmount').toFixed(2)+' GST = $'+sum('grossAmount').toFixed(2)+'. The PDF prints no extended rental total; conditional return charges excluded.');return out;
  }

  // An untotalled rental quote needs its own billing and tax confirmation.
  // Policies apply only to the exact PDF bytes reviewed by the user.
  const confirmedAusdirectQuotePricing = Object.freeze({
    '72b4d039f24715f15cd2b0c36dca0cafccba1acdccad355012c789b80608d7d7': Object.freeze({basis:'weekly',tax:'exclusive-gst'}),
    'b7ef519eea12d54ce74884f1acd143edc0a5ee4774a0638166b4830c9ebe1c0a': Object.freeze({basis:'weekly',weeks:3,tax:'exclusive-gst'})
  });
  async function readAusdirectRentalQuote(all, file) {
    try { return parseAusdirectRentalQuote(all); }
    catch (error) {
      if (!error.ausdirectPricingRequired) throw error;
      if (!file?.arrayBuffer || !globalThis.crypto?.subtle) throw new Error('The Ausdirect quote billing basis and GST treatment need confirmation. The PDF identity could not be checked; read it in a secure browser window.');
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())), value => value.toString(16).padStart(2, '0')).join('');
      const pricing = confirmedAusdirectQuotePricing[hash];
      if (pricing) return parseAusdirectRentalQuote(all, pricing);
      throw error;
    }
  }

  function parseHeight4HireQuote(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    const supplierClaim=all.some(i=>/^Height 4 Hire Pty Ltd$/i.test(clean(i.s))||/^www\.height4hire\.com\.au$/i.test(clean(i.s))||/^11142343539$/.test(clean(i.s)));
    const quoteClaim=all.some(i=>/^Hire Quotation$/i.test(clean(i.s))||/^Quote No:$/i.test(clean(i.s))||/^Date of Quote:$/i.test(clean(i.s)));
    if(!supplierClaim||!quoteClaim)return null;
    const fail=why=>{throw Error('Could not read the Height 4 Hire quotation: '+why+'. Review the PDF before adding lines.');};
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label),right=i=>i.x+i.w,used=new Set();
    const rows=items=>{const out=[];for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=out.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});}out.forEach(r=>r.t.sort((a,b)=>a.x-b.x));return out;};
    const money=(item,label)=>{const s=clean(item.s);if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(item);return n;};
    const stamp=(s,label)=>{const m=clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);if(!m)fail(label+' is invalid');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()+1!==+m[2]||d.getUTCDate()!==+m[1])fail(label+' is not a calendar date');return{time:d.getTime(),iso:m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0')};};
    const chargeClaim=s=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(s);
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page quotation is supported');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|RMB|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const title=find(all,/^Hire Quotation$/i,'quotation title'),supplier=find(all,/^Height 4 Hire Pty Ltd$/i,'supplier name'),abnHead=find(all,/^ABN:$/i,'supplier ABN heading');
    const abn=one(all.filter(i=>Math.abs(i.y-abnHead.y)<2&&i.x>right(abnHead)),'supplier ABN');if(clean(abn.s)!=='11142343539'||!(supplier.y>abnHead.y&&abnHead.y>title.y))fail('supplier ABN or identity positions changed');used.add(abn);
    find(all,/^www\.height4hire\.com\.au$/i,'supplier website');
    const count=find(all,/^Page \d+ of \d+$/i,'page count');if(clean(count.s)!=='Page 1 of 1')fail('the declared quotation page is incomplete');used.add(count);
    const field=(re,label)=>{const head=find(all,re,label+' heading'),value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+2),label);used.add(head);used.add(value);return{head,value};};
    const quote=field(/^Quote No:$/i,'quote number'),dateField=field(/^Date of Quote:$/i,'quote date');
    if(!/^\d+$/.test(clean(quote.value.s))||!(title.y>quote.head.y&&quote.head.y>dateField.head.y))fail('the quote number or header order is invalid');
    const reference=clean(quote.value.s),date=stamp(dateField.value.s,'quote date');
    // Phone numbers are contact data, including numeric-only customer values.
    for(const head of all.filter(i=>/^Phone:?$/i.test(clean(i.s)))){
      const value=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)-1&&i.x<(head.x<300?360:600)),'contact phone');
      if(!/^:?\s*\+?[\d ()-]{6,}$/.test(clean(value.s)))fail('a contact phone value is unsupported');used.add(head);used.add(value);
    }
    const h={qty:find(all,/^Qty$/i,'quantity column'),code:find(all,/^Rental No$/i,'rental number column'),description:find(all,/^Description$/i,'description column'),daily:find(all,/^Daily$/i,'daily reference-rate column'),weekly:find(all,/^Weekly$/i,'weekly reference-rate column'),items:find(all,/^Items$/i,'extended item column')};
    const keys=Object.keys(h);if(keys.some((key,n)=>Math.abs(h[key].y-h.qty.y)>2||n&&h[key].x<=h[keys[n-1]].x)||dateField.head.y<=h.qty.y)fail('the quotation columns or header positions changed');
    const summaryPatterns={rental:/^Rental Total:$/i,waiver:/^Damage Waiver:$/i,transport:/^Transport:$/i,environment:/^Environmental Levy:$/i,additional:/^Additional Charges:$/i,gst:/^GST:$/i,total:/^Total:$/i};
    const summaryInput=all.filter(i=>i.x>h.daily.x-8&&i.y<h.qty.y-3),summaries={},totals={};
    for(const [key,re]of Object.entries(summaryPatterns)){
      const head=find(summaryInput,re,key+' summary'),value=one(summaryInput.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3),key+' summary amount');
      if(Math.abs(right(value)-right(h.items))>4)fail('a summary amount is outside the printed amount column');
      used.add(head);summaries[key]=head;totals[key]=money(value,key+' summary amount');
    }
    const summaryOrder=Object.keys(summaryPatterns);if(summaryOrder.some((key,n)=>n&&summaries[key].y>=summaries[summaryOrder[n-1]].y))fail('the quotation financial summary order changed');
    const periodHead=find(all,/^Quotation covers rental period from:$/i,'quoted hire period'),periodRow=all.filter(i=>Math.abs(i.y-periodHead.y)<2&&i.x>right(periodHead)+2&&i.x<summaries.rental.x-4),toHead=find(periodRow,/^to$/i,'hire-period separator');
    if(Math.abs(periodHead.y-summaries.rental.y)>2)fail('the quoted period is outside its rental summary row');
    const from=one(periodRow.filter(i=>i.x<toHead.x),'hire start date'),to=one(periodRow.filter(i=>i.x>right(toHead)),'hire end date');
    if(periodRow.length!==3)fail('the hire period is ambiguous');
    const hireStart=stamp(from.s,'hire start date'),hireEnd=stamp(to.s,'hire end date');if(hireEnd.time<=hireStart.time)fail('the quoted hire period is not in increasing order');[periodHead,toHead,from,to].forEach(i=>used.add(i));
    const body=all.filter(i=>i.y<h.qty.y-3&&i.y>summaries.rental.y+3),limits=[h.qty.x-4,h.code.x-4,h.description.x-4,h.daily.x-15,h.weekly.x-15,h.items.x-15];
    const column=i=>{if(i.x<limits[0])fail('an item lies before the quantity column');let n=0;while(n+1<limits.length&&i.x>=limits[n+1])n++;return keys[n];};
    const anchors=body.filter(i=>column(i)==='qty').sort((a,b)=>b.y-a.y),assigned=new Set(),out=[],categories={rental:0,transport:0,additional:0},codes=new Set();let rentalCount=0;
    if(anchors.length!==5)fail('the equipment, delivery, pickup and fuel-levy rows are incomplete or duplicated');
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+2:summaries.rental.y+3,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower),cells=Object.fromEntries(keys.map(key=>[key,block.filter(i=>column(i)===key)]));
      const cell=(key,optional=false)=>{if(optional&&!cells[key].length)return null;return one(cells[key],'item '+key);};
      const qty=cell('qty');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(qty.s)))fail('an item quantity is unreadable');const quantity=num(qty.s);if(!(quantity>0&&quantity<=1e6))fail('an item quantity is outside the supported range');
      const description=clean(rows(cells.description).map(row=>row.t.map(i=>i.s).join(' ')).join(' '));if(!description)fail('an item description is missing');
      const codeCell=cell('code',true),daily=cell('daily',true),weekly=cell('weekly',true),amountCell=cell('items',true);let amount,details='',kind;
      if(!codeCell){
        if(!daily||!weekly||amountCell||!Number.isInteger(quantity)||rentalCount++)fail('the single quoted equipment row is incomplete or ambiguous');
        const dailyRate=money(daily,'daily reference rate'),weeklyRate=money(weekly,'weekly reference rate'),equipmentText=description.replace(/\b\d+(?:\.\d+)?\s*(?:ft|m|mm|cm|metres?|meters?)\b/gi,'');if(dailyRate<=0||weeklyRate<=0||/[$€£¥]|\d[\d,]*\.\d+/.test(equipmentText)||chargeClaim(description)&&/\d/.test(description))fail('an equipment description or reference rate is unsupported');
        amount=totals.rental;kind='rental';details=' [quoted hire '+hireStart.iso+' to '+hireEnd.iso+'; printed daily '+clean(daily.s)+'; weekly '+clean(weekly.s)+'; quoted period total $'+amount.toFixed(2)+']';
      }else{
        if(daily||weekly||!amountCell)fail('a delivery, pickup or fuel charge has mixed pricing columns');
        const code=clean(codeCell.s).toUpperCase();if(codes.has(code))fail('a quoted service code is duplicated');codes.add(code);
        if(code==='DELIVERY'){
          if(!/^Delivery(?:\s+\(out of hours charge\s+(?:1[0-2]|[1-9])(?:am|pm)\))?$/i.test(description))fail('the delivery description is unsupported');kind='transport';
        }else if(code==='PICKUP'){
          if(!/^Pick\s*Up$/i.test(description))fail('the pickup description is unsupported');kind='transport';
        }else if(/^FUEL LEVY - [DP]$/.test(code)){
          const pattern=code.endsWith('D')?/^Fuel Levy - Delivery \((\d+(?:\.\d{1,3})?)%\)$/i:/^Fuel Levy - Pick-Up \((\d+(?:\.\d{1,3})?)%\)$/i,match=description.match(pattern);
          if(!match||!(Number(match[1])>0&&Number(match[1])<=100))fail('a fuel-levy description or printed percentage is invalid');kind='additional';
        }else fail('an unknown quoted service requires review');
        amount=money(amountCell,'extended item charge');
      }
      if(!(amount>0))fail('a billed quotation charge must be positive');
      const unitCost=amount/quantity;if(!Number.isFinite(unitCost)||Math.abs(unitCost-Number(unitCost.toFixed(4)))>1e-9||!cents(r2(quantity*unitCost),amount))fail('a quoted period/item charge cannot be represented by its printed quantity');
      const gstAmount=r2(amount*.1);out.push({...mk((codeCell?clean(codeCell.s)+' ':'')+description+details,quantity,Number(unitCost.toFixed(4)),'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',gstCalculated:true});categories[kind]=r2(categories[kind]+amount);block.forEach(i=>{assigned.add(i);used.add(i);});
    }
    if(rentalCount!==1||['DELIVERY','PICKUP','FUEL LEVY - D','FUEL LEVY - P'].some(code=>!codes.has(code))||body.some(i=>!assigned.has(i)))fail('a quoted equipment or service cell was not assigned exactly once');
    if(Object.keys(categories).some(key=>!cents(categories[key],totals[key])))fail('equipment, transport or additional item charges do not match their printed category totals');
    for(const [key,label]of [['waiver','Damage Waiver'],['environment','Environmental Levy']])if(totals[key]>0){const amount=totals[key],gstAmount=r2(amount*.1);out.push({...mk(label,1,amount,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',gstCalculated:true});}
    const net=r2(totals.rental+totals.waiver+totals.transport+totals.environment+totals.additional),sum=key=>r2(out.reduce((s,i)=>s+i[key],0));
    if(net<=0||!cents(sum('amount'),net)||!cents(sum('gstAmount'),totals.gst)||!cents(r2(net+totals.gst),totals.total)||!cents(sum('grossAmount'),totals.total))fail('quoted charges, per-line GST or total do not reconcile');
    // These numbered terms describe the contract. The explicit quotation
    // summaries establish any billed waiver and levy; percentages do not.
    const validity=find(all,/^This quote is valid for \d+ days and is subject to stock availability when your order is received$/i,'quotation validity statement');used.add(validity);
    if(!(validity.y<summaries.total.y&&validity.y>count.y))fail('the quotation footer order changed');
    const conditions=all.filter(i=>i.y<summaries.total.y-3&&i.y>validity.y+3),conditionRows=rows(conditions);
    const terms=[
      ['Environmental Levy:',/^An environmental levy will be applied to each contract\.$/i],
      ['Damage Waiver:',/^(\d+(?:\.\d+)?)% Damage waiver will be automatically applied to all equipment hire unless the hirer provides adequate insurance coverage prior to the commencement of the hire\.$/i],
      ['Terms and Conditions:',/^All hires are subject to the terms and conditions of Height 4 Hire & Global Hire & Services\.$/i],
      ['Downtime:',/^Downtime due to inclement weather, industrial disputes, Rostered Days Off \(RDOs\), or similar events is factored into the hire rates\.$/i],
      ['Other Charges:',/^May include Excessive Cleaning, Diesel Used and Safety Harnesses etc\.$/i],
    ];
    if(conditionRows.length!==terms.length)fail('the numbered contract terms are incomplete or contain an additional section');
    conditionRows.forEach((row,n)=>{const [label,re]=terms[n];if(row.t.length!==3||clean(row.t[0].s)!==String(n+1)+'.'||clean(row.t[1].s).toLowerCase()!==label.toLowerCase()||!re.test(clean(row.t[2].s)))fail('a contract term is missing, changed or contains an unsupported charge');if(n===1){const percent=Number(clean(row.t[2].s).match(re)[1]);if(!(percent>0&&percent<=100))fail('the contract damage-waiver percentage is invalid');}row.t.forEach(i=>used.add(i));});
    const unused=all.filter(i=>!used.has(i));if(unused.some(i=>/[$€£¥]|\d[\d,]*\.\d+/.test(clean(i.s))||isNum(i.s)))fail('an unassigned quotation amount, quantity or rate needs review');
    for(const row of rows(unused))if(row.t.some(i=>chargeClaim(i.s))&&row.t.some(i=>/\d/.test(i.s)))fail('an unassigned quotation charge needs review');
    const metadata={supplier:'Height 4 Hire Pty Ltd',supplierAbn:'11142343539',quoteNumber:reference,date:date.iso,documentType:'Hire Quotation',hireStart:hireStart.iso,hireEnd:hireEnd.iso};out.forEach(i=>{i.supplierRef=reference;i.documentMetadata=metadata;i.check='check';});
    log('Read Height 4 Hire quotation: '+out.length+' separate charge(s); $'+net.toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.total.toFixed(2)+'. The printed rental-period total and flat service charges are authoritative; daily/weekly reference rates and contract percentages are descriptive.');
    return out;
  }

  function parseHeight4HireInvoice(all) {
    if(!all.some(i=>/^Height 4 Hire Pty Ltd$/i.test(i.s.trim())))return null;
    const fail=why=>{throw Error('Could not read the Height 4 Hire invoice: '+why+'. Review the PDF before adding lines.');};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(items,re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
    const money=(item,label)=>{
      if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(item.s)))fail(label+' must be a nonnegative printed amount with two decimals');
      return num(item.s);
    };
    const stamp=(text,time=false)=>{
      const m=String(text).match(time?/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/:/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if(!m)fail('a date or hire time is unreadable');
      const day=+m[1],month=+m[2],year=+m[3],hour=time?+m[4]:0,minute=time?+m[5]:0,date=new Date(Date.UTC(year,month-1,day,hour,minute));
      if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day||hour>23||minute>59)fail('a date or hire time is invalid');
      return date.getTime();
    };
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    const headings={line:/^Line No\.$/i,plant:/^Plant No\.$/i,description:/^Description$/i,status:/^Status$/i,from:/^Hire Period From$/i,to:/^Hire Period To$/i,min:/^Min\. Charge$/i,daily:/^Daily Rate$/i,weekly:/^Weekly Rate$/i,monthly:/^Monthly$/i,days:/^Days$/i,qty:/^Qty\.$/i,cost:/^Unit Cost$/i,amount:/^Line Total$/i};
    const fields=Object.keys(headings),out=[],numbers=[],categories={rental:0,transport:0,additional:0},usedMoney=new Set(),transportKinds=new Set();let identity;
    const totalLabels={rental:/^Total Rental$/i,transport:/^(?:Delivery\s*\/\s*Pickup|Pickup|Delivery)$/i,additional:/^Additional Charges$/i,net:/^Total Excluding GST$/i,gst:/^GST$/i,total:/^Invoice Total:$/i,paid:/^Less Payment$/i,due:/^Total Amount Due$/i};
    const rentalSummary=find(all,totalLabels.rental,'rental total heading');
    const summaryArea=all.filter(i=>i.page===rentalSummary.page&&i.y<=rentalSummary.y+2&&i.x>=rentalSummary.x-5);
    const summaries=Object.fromEntries(Object.entries(totalLabels).map(([key,re])=>[key,find(summaryArea,re,key+' total heading')]));
    if(Object.values(summaries).some(i=>i.page!==pages[pages.length-1]))fail('financial totals must appear together on the last page');
    if(Object.values(summaries).some((i,n,a)=>n&&i.y>=a[n-1].y))fail('financial total order changed');
    const totals={};
    for(const [key,head] of Object.entries(summaries)){
      const item=one(all.filter(i=>i.page===head.page&&Math.abs(i.y-head.y)<2&&i.x>head.x+head.w&&isNum(i.s)),key+' total');
      totals[key]=money(item,key+' total');usedMoney.add(item);
    }
    if(!cents(r2(totals.rental+totals.transport+totals.additional),totals.net)||!cents(r2(totals.net+totals.gst),totals.total)||!cents(r2(totals.total-totals.paid),totals.due))fail('printed financial totals do not reconcile');
    for(let p=0;p<pages.length;p++){
      const page=pages[p],input=all.filter(i=>i.page===page);
      const invoice=find(input,/^INVOICE NO\. \d+$/i,'invoice number').s.match(/\d+$/)[0];
      const contractHead=find(input,/^TAX INVOICE FOR HIRE CONTRACT NO\. \d+$/i,'hire contract');
      const contract=contractHead.s.match(/\d+$/)[0];
      find(input.filter(i=>i.y>contractHead.y),/^Height 4 Hire Pty Ltd$/i,'supplier name');
      const abnHead=find(input.filter(i=>i.y>contractHead.y),/^ABN:$/i,'supplier ABN heading');
      const abn=one(input.filter(i=>Math.abs(i.y-abnHead.y)<2&&i.x>abnHead.x+abnHead.w&&/^\d{11}$/.test(i.s)),'supplier ABN').s;
      if(abn!=='11142343539')fail('supplier ABN changed');
      const dateHead=find(input,/^Invoice Date:$/i,'invoice date heading');
      const date=one(input.filter(i=>Math.abs(i.y-dateHead.y)<2&&i.x>dateHead.x+dateHead.w&&/^\d{2}\/\d{2}\/\d{4}$/.test(i.s)),'invoice date').s;
      stamp(date);
      const orderHead=find(input,/^Order No\.:$/i,'source order heading');
      const orderCells=input.filter(i=>Math.abs(i.y-orderHead.y)<2&&i.x>orderHead.x+orderHead.w);
      if(orderCells.length>1)fail('source order number is ambiguous');
      const sourceOrder=orderCells[0]?.s||'';
      const current={invoice,contract,date,sourceOrder};
      if(identity&&Object.keys(current).some(k=>current[k]!==identity[k]))fail('invoice identity differs between pages');
      identity=current;
      const footer=find(input,/^Page \d+ of \d+$/i,'page number'),pageMatch=footer.s.match(/^Page (\d+) of (\d+)$/i);
      if(+pageMatch[1]!==p+1||+pageMatch[2]!==pages.length||page!==p+1)fail('pages are missing, duplicated or out of order');
      const h=Object.fromEntries(Object.entries(headings).map(([key,re])=>[key,find(input,re,key+' column heading')]));
      if(Object.values(h).some((i,n,a)=>Math.abs(i.y-h.line.y)>2||n&&i.x<=a[n-1].x))fail('table columns changed');
      find(input.filter(i=>Math.abs(i.y-(h.line.y-8))<2),/^\(ex GST\)$/i,'line ex-GST heading');
      find(input.filter(i=>Math.abs(i.y-(h.line.y-8))<2),/^Chgd\.$/i,'charged days heading');
      const limits=fields.map(key=>h[key].x-4),column=i=>{
        // Printed prices are right-aligned. Thousands separators widen a line
        // total to the left of its heading without moving it into Unit Cost.
        if(isNum(i.s)&&i.x>h.cost.x+h.cost.w+4&&Math.abs(i.x+i.w-(h.amount.x+h.amount.w))<4)return 'amount';
        if(isNum(i.s)&&i.x>h.qty.x+h.qty.w+4&&Math.abs(i.x+i.w-(h.cost.x+h.cost.w))<4)return 'cost';
        let n=0;while(n+1<limits.length&&i.x>=limits[n+1])n++;return fields[n];
      };
      const bottom=page===summaries.rental.page?summaries.rental.y+4:footer.y+8;
      if(bottom>=h.line.y-12)fail('item table overlaps the financial totals');
      const body=input.filter(i=>i.y<h.line.y-12&&i.y>bottom&&i.x>=limits[0]);
      const anchors=body.filter(i=>column(i)==='amount'&&isNum(i.s)).sort((a,b)=>b.y-a.y),assigned=new Set();
      for(let n=0;n<anchors.length;n++){
        const anchor=anchors[n],row=body.filter(i=>Math.abs(i.y-anchor.y)<2);
        const cell=(key,optional=false)=>{
          const items=row.filter(i=>column(i)===key);
          if(optional&&!items.length)return null;
          const result=one(items,'item '+key);assigned.add(result);return result;
        };
        const sequence=num(cell('line').s);
        if(!Number.isInteger(sequence)||sequence<=0)fail('an item line number is invalid');
        numbers.push(sequence);
        const code=clean(cell('plant').s),qtyCell=cell('qty'),quantity=num(qtyCell.s),amount=money(anchor,'line amount');assigned.add(anchor);usedMoney.add(anchor);
        if(!code||!Number.isFinite(quantity)||quantity<=0||quantity>1e6||amount<=0)fail('a line has an invalid code, quantity or amount');
        const lower=n+1<anchors.length?anchors[n+1].y+2:bottom;
        const descriptionItems=body.filter(i=>column(i)==='description'&&i.y<anchor.y+2&&i.y>lower).sort((a,b)=>b.y-a.y||a.x-b.x);
        const description=clean(descriptionItems.map(i=>i.s).join(' '));
        if(!description||!row.some(i=>column(i)==='description'))fail('an item description is missing');
        const status=cell('status',true),from=cell('from',true),to=cell('to',true),days=cell('days',true),cost=cell('cost',true);
        const rateCells=Object.fromEntries(['min','daily','weekly','monthly'].map(k=>[k,cell(k,true)]));
        for(const [key,item] of Object.entries(rateCells))if(item){money(item,key+' rate');usedMoney.add(item);}
        let unitCost,details='',kind;
        if(status||from||to||days||Object.values(rateCells).some(Boolean)){
          if(!status||!from||!to||!days||!Object.values(rateCells).some(Boolean))fail('a rental period, day count or rate is incomplete');
          if(stamp(to.s,true)<=stamp(from.s,true))fail('a rental period is not in increasing order');
          const chargedDays=num(days.s);
          if(!Number.isFinite(chargedDays)||chargedDays<=0||chargedDays>1e5)fail('charged hire days are invalid');
          // Daily and weekly columns are reference rates. The printed extended
          // period charge is authoritative; no working-week multiplier is guessed.
          unitCost=cost?money(cost,'rental unit cost'):amount/quantity;
          if(cost)usedMoney.add(cost);
          const labels={min:'minimum',daily:'daily',weekly:'weekly',monthly:'monthly'};
          const rates=Object.entries(rateCells).filter(([,i])=>i).map(([key,i])=>labels[key]+' '+i.s).join('; ');
          details=' [hire '+from.s+' to '+to.s+'; '+chargedDays+' days charged; '+clean(status.s)+'; printed '+rates+'; period charge $'+amount.toFixed(2)+']';
          kind='rental';
        }else{
          if(!cost)fail('a non-rental unit cost is missing');
          unitCost=money(cost,'item unit cost');usedMoney.add(cost);
          kind=/^(Delivery|Pickup Charge)$/i.test(code)?'transport':'additional';
          if(kind==='transport')transportKinds.add(/^Delivery$/i.test(code)?'delivery':'pickup');
        }
        if(!Number.isFinite(unitCost)||unitCost<0||Math.abs(unitCost-Number(unitCost.toFixed(4)))>1e-9||!cents(r2(quantity*unitCost),amount))fail('item quantity and period/unit price do not reconcile');
        categories[kind]=r2(categories[kind]+amount);
        const gstAmount=r2(amount*.1),[day,month,year]=date.split('/');
        out.push({...mk(code+' '+description+details,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',supplierRef:invoice,documentMetadata:{supplier:'Height 4 Hire Pty Ltd',invoiceNumber:invoice,date:year+'-'+month+'-'+day,hireContract:contract}});
      }
      if(body.some(i=>column(i)!=='description'&&isNum(i.s)&&!assigned.has(i)))fail('an unassigned item quantity, rate or amount needs review');
      if(input.some(i=>/\$/.test(i.s)&&!usedMoney.has(i)))fail('an unassigned monetary charge needs review');
    }
    if(!out.length||[...numbers].sort((a,b)=>a-b).some((n,i)=>n!==i+1))fail('item line numbers are missing or duplicated');
    // Pickup-only and delivery-only summaries must describe their actual
    // transport rows. The combined summary can contain either or both.
    const transportLabel=clean(summaries.transport.s).toLowerCase();
    if(['pickup','delivery'].includes(transportLabel)&&[...transportKinds].some(kind=>kind!==transportLabel))fail('the transport summary does not match the billed delivery/pickup rows');
    if(Object.keys(categories).some(key=>!cents(categories[key],totals[key])))fail('rental, delivery/pickup or additional charges do not match their printed subtotals');
    if(!cents(r2(out.reduce((s,i)=>s+i.amount,0)),totals.net)||!cents(r2(out.reduce((s,i)=>s+i.gstAmount,0)),totals.gst))fail('item charges or line GST do not match printed totals');
    log('Read Height 4 Hire: '+out.length+' charge(s) across '+pages.length+' page(s); $'+totals.net.toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.total.toFixed(2)+'. Equipment quantities and printed rental-period charges retained; GST checked per line.');
    return out;
  }

  function parseAustainInvoice(all) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^AUSTAIN\s*-\s*BRISBANE$/i.test(clean(i.s)))||!all.some(i=>/^TAX INVOICE$|^QTY SUPP$|^INVOICE DATE$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Austain invoice: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label);
    const money=(i,label)=>{if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a nonnegative printed amount with two decimals');const value=num(i.s);if(value>1e8)fail(label+' exceeds the supported amount');return value;};
    const count=(i,label)=>{if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?$/.test(clean(i.s)))fail(label+' is unreadable');const value=num(i.s);if(value>1e6)fail(label+' exceeds the supported quantity');return value;};
    if(new Set(all.map(i=>i.page)).size!==1)fail('multi-page invoices need review');
    find(/^Email\s*:\s*brisbane@austain\.com\.au$/i,'supplier email');find(/^TAX INVOICE$/i,'tax invoice title');
    const beside=(h,re,label)=>one(all.filter(i=>Math.abs(i.y-h.y)<2&&i.x>h.x+h.w&&re.test(clean(i.s))),label).s;
    const invoiceHead=find(/^NUMBER$/i,'invoice number heading'),reference=clean(beside(invoiceHead,/^BN\d+$/i,'invoice number'));
    const dateHead=find(/^INVOICE DATE$/i,'invoice date heading'),date=beside(dateHead,/^\d{2}\/\d{2}\/\d{4}$/,'invoice date');
    const [day,month,year]=date.split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('invoice date is invalid');
    const pageHead=find(/^PAGE No\.$/i,'invoice page heading'),page=clean(beside(pageHead,/^\d+ of \d+$/i,'invoice page count'));
    const stackHead=find(/^PAGE:$/i,'left page heading');
    const stack=all.filter(i=>i.y<stackHead.y-4&&i.y>stackHead.y-75&&i.x>stackHead.x-4&&i.x<stackHead.x+stackHead.w+4).sort((a,b)=>b.y-a.y||a.x-b.x).map(i=>clean(i.s)).join(' ');
    if(page!=='1 of 1'||stack!==page)fail('the two printed page counts disagree or are incomplete');
    // As in the quote layout, the supplier ABN is artwork. CUSTOMER ABN is
    // the buyer's identifier and never used as the supplier or invoice number.
    const codeHead=find(/^PRODUCT CODE$/i,'product code heading'),descHead=find(/^PRODUCT DESCRIPTION$/i,'product description heading');
    const heading=(re,label)=>one(all.filter(i=>Math.abs(i.y-codeHead.y)<2&&re.test(clean(i.s))),label);
    const h={ordered:heading(/^QTY ORD$/i,'ordered quantity heading'),supplied:heading(/^QTY SUPP$/i,'supplied quantity heading'),backorder:heading(/^BACKORDER$/i,'backorder heading'),price:heading(/^UNIT PRICE$/i,'price heading'),per:heading(/^UNIT$/i,'price divisor heading'),terms:heading(/^TERMS$/i,'pricing terms heading'),amount:heading(/^AMOUNT \(EX GST\)$/i,'ex-GST amount heading')};
    const taxHead=one(all.filter(i=>i.x>h.amount.x+h.amount.w&&Math.abs(i.y-codeHead.y)<6&&/^TAX$/i.test(i.s)),'tax heading');
    const taxCodeHead=one(all.filter(i=>i.x>h.amount.x+h.amount.w&&Math.abs(i.y-codeHead.y)<6&&/^CODE$/i.test(i.s)),'tax code heading');
    if(!(codeHead.x<descHead.x&&descHead.x<h.ordered.x&&Object.values(h).every((i,n,a)=>!n||i.x>a[n-1].x)&&h.amount.x<taxHead.x))fail('table column order changed');
    const netHead=find(/^NET AMOUNT$/i,'net amount heading'),gstHead=find(/^GST$/i,'GST total heading'),totalHead=find(/^AMOUNT \$$/i,'gross amount heading'),totalTitle=find(/^TOTAL$/i,'gross total title'),legendHead=find(/^TAX CODE$/i,'tax legend'),rateHead=find(/^TAX RATE$/i,'tax rate legend');
    if(!(codeHead.y>legendHead.y&&legendHead.y>netHead.y&&netHead.y>gstHead.y&&gstHead.y>totalTitle.y&&totalTitle.y>totalHead.y))fail('financial summary positions changed');
    const used=new Set(),summary=(head,label,low=head.y-2,high=head.y+2)=>{
      const value=one(all.filter(i=>i.y>low&&i.y<high&&i.x>h.amount.x-6&&isNum(i.s)),label);used.add(value);return money(value,label);
    };
    const net=summary(netHead,'net amount'),gst=summary(gstHead,'GST total'),total=summary(totalHead,'gross total',totalHead.y-5,totalTitle.y-2);
    if(net<=0||!cents(r2(net+gst),total))fail('printed financial totals do not reconcile');
    if(Math.abs(legendHead.y-rateHead.y)>2)fail('tax legend columns changed');
    const legend=all.filter(i=>i.y<legendHead.y-3&&i.y>totalTitle.y&&i.x<descHead.x);
    const taxRate=code=>{
      const marker=one(legend.filter(i=>clean(i.s)===code&&i.x<rateHead.x-10),'tax legend code');
      const rate=one(legend.filter(i=>i.x>rateHead.x-6&&Math.abs(i.y-marker.y)<2),'tax legend rate');
      if(code==='G'&&/^10(?:\.0+)?%$/.test(clean(rate.s)))return .1;
      if(code==='E'&&/^Exempt$/i.test(clean(rate.s)))return 0;
      fail('item tax code or tax legend is unsupported');
    };
    const starts=[codeHead.x-6,codeHead.x+codeHead.w+10,h.ordered.x-6,h.supplied.x-6,h.backorder.x-6,h.price.x-6,h.per.x-6,h.terms.x-6,h.amount.x-6,taxHead.x-6];
    const inColumn=(i,n)=>i.x>=starts[n]&&(n===starts.length-1||i.x<starts[n+1]);
    const body=all.filter(i=>i.y<Math.min(codeHead.y,descHead.y,taxHead.y,taxCodeHead.y)-3&&i.y>legendHead.y+3),anchors=body.filter(i=>inColumn(i,8)&&isNum(i.s)).sort((a,b)=>b.y-a.y),assigned=new Set();
    if(!anchors.length)fail('no printed invoice line amounts found');
    const out=[];let freePickup=0,unbilled=0;
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],row=body.filter(i=>Math.abs(i.y-anchor.y)<3);
      const cell=(col,label,optional=false)=>{const a=row.filter(i=>inColumn(i,col));if(optional&&!a.length)return null;const result=one(a,label);assigned.add(result);return result;};
      const sequence=one(row.filter(i=>i.x<starts[0]),'line number');assigned.add(sequence);if(num(sequence.s)!==n+1)fail('line numbering is incomplete or duplicated');
      const code=clean(cell(0,'product code').s),ordered=count(cell(2,'ordered quantity'),'ordered quantity'),quantity=count(cell(3,'supplied quantity'),'supplied quantity'),backCell=cell(4,'backorder quantity',true),backorder=backCell?count(backCell,'backorder quantity'):null;
      const priceCell=cell(5,'unit price'),price=money(priceCell,'unit price'),per=count(cell(6,'price divisor'),'price divisor'),terms=clean(cell(7,'pricing terms').s),taxCode=clean(cell(9,'item tax code').s),amount=money(cell(8,'line amount'),'line amount');used.add(priceCell);used.add(anchor);
      const lower=n+1<anchors.length?anchors[n+1].y+3:legendHead.y+3;
      const descCells=body.filter(i=>inColumn(i,1)&&i.y<anchor.y+3&&i.y>lower).sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(descCells.map(i=>i.s).join(' '));descCells.forEach(i=>assigned.add(i));
      if(!/^[A-Z0-9][A-Z0-9-]*$/.test(code)||!description||!row.some(i=>inColumn(i,1)))fail('a product code or description is incomplete');
      if(ordered<=0||per<=0||!cents(r2(quantity*price/per),amount))fail('supplied quantity, price divisor and printed amount do not reconcile');
      if(terms!=='NET')fail('item pricing terms are unsupported');
      const rate=taxRate(taxCode);
      if(quantity===0){if(amount!==0)fail('an unsupplied item has a charge');unbilled++;continue;}
      if(amount===0){if(code!=='FBPUP'||!/^FREIGHT - PICK UP$/i.test(description)||price!==0||quantity!==1||per!==1)fail('an unrecognised zero-value row needs review');freePickup++;continue;}
      const unitCost=price/per;if(Math.abs(unitCost-Number(unitCost.toFixed(4)))>1e-9)fail('a converted unit price needs more than four decimal places');
      const orderNote=ordered!==quantity||backorder>0?' [ordered '+ordered+'; supplied '+quantity+(backorder!==null?'; backorder '+backorder:'')+']':'';
      const gstAmount=r2(amount*rate);
      out.push({...mk(code+' '+description+(per!==1?' [quoted $'+price.toFixed(2)+' per '+per+']':'')+orderNote,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),gstCalculated:true,tax:rate===.1?'GST Applied':'No GST Applied',supplierRef:reference,documentMetadata:{supplier:'Austain - Brisbane',invoiceNumber:reference,documentType:'Tax Invoice',date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')}});
    }
    if(body.some(i=>!assigned.has(i)))fail('an unassigned invoice table cell needs review');
    if(all.some(i=>i.y<legendHead.y-3&&!used.has(i)&&(isNum(i.s)||/^(?:[+-]|\()?\s*\$/.test(clean(i.s)))))fail('an unassigned financial total needs review');
    if(!out.length||!cents(r2(out.reduce((s,i)=>s+i.amount,0)),net)||!cents(r2(out.reduce((s,i)=>s+i.gstAmount,0)),gst))fail('supplied product charges or line GST do not reconcile to printed totals');
    log('Read Austain invoice: '+out.length+' billed product line(s) using QTY SUPP; $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Excluded '+freePickup+' free pickup freight and '+unbilled+' unsupplied row(s).');
    return out;
  }

  function parseAustainQuote(all) {
    if(!all.some(i=>/^AUSTAIN\s*-\s*BRISBANE$/i.test(i.s.trim())))return null;
    const fail=why=>{throw Error('Could not read the Austain quote: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label);
    const moneyValue=(item,label)=>{if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(item.s)))fail(label+' must be a nonnegative printed amount with two decimals');return num(item.s);};
    if(new Set(all.map(i=>i.page)).size!==1)fail('multi-page quotes need review');
    // The supplier ABN is image artwork; the extractable CUSTOMER ABN belongs
    // to the buyer. Identify this text layout by its branch and supplier domain.
    find(/^Email\s*:\s*brisbane@austain\.com\.au$/i,'supplier email');
    find(/^QUOTATION$/i,'quotation heading');
    const quoteHeading=find(/^QUOTE NUMBER$/i,'quote number heading');
    const labelledValue=(h,re,label)=>one(all.filter(i=>Math.abs(i.y-h.y)<2&&i.x>h.x+h.w&&re.test(clean(i.s))),label).s;
    const reference=labelledValue(quoteHeading,/^QBN\d+$/i,'quote number');
    const pageHeading=find(/^PAGE$/i,'page heading');
    if(labelledValue(pageHeading,/^\d+\s+of\s+\d+$/i,'page count')!=='1 of 1')fail('page count is unsupported');
    const dateHeadings=all.filter(i=>/^QUOTE DATE$/i.test(clean(i.s)));
    if(dateHeadings.length!==2)fail('quote date headings are missing or duplicated');
    // Title date is alongside its label; customer-header date is underneath.
    const dates=dateHeadings.map(h=>h.x>quoteHeading.x-10
      ?labelledValue(h,/^\d{2}\/\d{2}\/\d{4}$/,'quote title date')
      :one(all.filter(i=>i.y<h.y-2&&i.y>h.y-25&&Math.abs(i.x-h.x)<10&&/^\d{2}\/\d{2}\/\d{4}$/.test(i.s)),'quote date').s);
    if(new Set(dates).size!==1)fail('printed quote dates disagree');
    const [day,month,year]=dates[0].split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('quote date is invalid');
    const codeHead=find(/^PRODUCT CODE$/i,'product code heading'),descHead=find(/^PRODUCT DESCRIPTION$/i,'description heading');
    const col=(re,label)=>one(all.filter(i=>Math.abs(i.y-codeHead.y)<3&&re.test(clean(i.s))),label);
    const h={qty:col(/^QUANTITY$/i,'quantity heading'),price:col(/^UNIT PRICE$/i,'unit price heading'),per:col(/^UNIT$/i,'price divisor heading'),terms:col(/^TERMS$/i,'terms heading'),amount:col(/^AMOUNT \(EX GST\)$/i,'ex-GST amount heading')};
    const taxHead=one(all.filter(i=>i.x>h.amount.x+h.amount.w&&Math.abs(i.y-codeHead.y)<6&&/^TAX$/i.test(i.s)),'tax heading');
    one(all.filter(i=>i.x>h.amount.x+h.amount.w&&Math.abs(i.y-codeHead.y)<6&&/^CODE$/i.test(i.s)),'tax code heading');
    if(!(codeHead.x<descHead.x&&descHead.x<h.qty.x&&h.qty.x<h.price.x&&h.price.x<h.per.x&&h.per.x<h.terms.x&&h.terms.x<h.amount.x&&h.amount.x<taxHead.x))fail('table columns changed');
    const netHead=find(/^NET AMOUNT$/i,'net amount heading'),gstHead=find(/^GST$/i,'GST heading'),totalHead=find(/^AMOUNT \$$/i,'total amount heading');
    const totalTitle=find(/^TOTAL$/i,'total heading');
    if(!(codeHead.y>netHead.y&&netHead.y>gstHead.y&&gstHead.y>totalTitle.y&&totalTitle.y>totalHead.y))fail('printed totals positions changed');
    const money=head=>moneyValue(one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>h.amount.x&&isNum(i.s)),'printed total'),'printed total');
    const net=money(netHead),gst=money(gstHead),total=money(totalHead);
    if(net<=0||gst<0||!cents(r2(net+gst),total))fail('printed totals do not reconcile');
    const legendHead=find(/^TAX CODE$/i,'tax legend'),rateHead=find(/^TAX RATE$/i,'tax rate legend');
    if(Math.abs(legendHead.y-rateHead.y)>2||legendHead.y>=codeHead.y||legendHead.y<=netHead.y)fail('tax legend positions changed');
    const legend=all.filter(i=>i.y<legendHead.y-3&&i.y>totalHead.y&&i.x<descHead.x);
    const taxRate=code=>{
      const marker=one(legend.filter(i=>clean(i.s)===code&&i.x<rateHead.x),'tax legend code');
      const rate=one(legend.filter(i=>i.x>=rateHead.x-6&&Math.abs(i.y-marker.y)<2),'tax legend rate');
      if(code==='G'&&rate.s==='10%')return .1;
      if(code==='E'&&/^Exempt$/i.test(rate.s))return 0;
      fail('tax legend is unsupported');
    };
    const body=all.filter(i=>i.y<Math.min(codeHead.y,descHead.y)-3&&i.y>legendHead.y+3);
    const starts=[codeHead.x-6,codeHead.x+codeHead.w+10,h.qty.x-6,h.price.x-6,h.per.x-6,h.terms.x-6,h.amount.x-6,taxHead.x-6];
    const inColumn=(i,n)=>i.x>=starts[n]&&(n===starts.length-1||i.x<starts[n+1]);
    const anchors=body.filter(i=>inColumn(i,6)&&isNum(i.s)).sort((a,b)=>b.y-a.y);
    if(!anchors.length)fail('no printed item amounts found');
    const out=[],assigned=new Set();let skipped=0;
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],row=body.filter(i=>Math.abs(i.y-anchor.y)<3);
      const cell=(index,label)=>{const found=one(row.filter(i=>inColumn(i,index)),label);assigned.add(found);return found;};
      const sequence=one(row.filter(i=>i.x<starts[0]),'line number');assigned.add(sequence);
      if(num(sequence.s)!==n+1)fail('line numbering is incomplete or out of order');
      const code=clean(cell(0,'product code').s),quantity=num(cell(2,'quantity').s),price=moneyValue(cell(3,'unit price'),'unit price'),per=num(cell(4,'price divisor').s),terms=clean(cell(5,'item terms').s),taxCode=clean(cell(7,'item tax code').s),amount=moneyValue(anchor,'item amount');
      assigned.add(anchor);
      const lower=n+1<anchors.length?anchors[n+1].y+3:legendHead.y+3;
      const detail=body.filter(i=>inColumn(i,1)&&i.y<anchor.y+3&&i.y>lower).sort((a,b)=>b.y-a.y||a.x-b.x);
      const description=clean(detail.map(i=>i.s).join(' '));
      if(!/^[A-Z0-9][A-Z0-9-]*$/.test(code)||!description||!row.some(i=>inColumn(i,1)))fail('a product code or description is incomplete');
      if(!Number.isFinite(quantity)||quantity<=0||quantity>1e6||!Number.isFinite(price)||price<0||!Number.isFinite(per)||per<=0||per>1e6||!cents(r2(quantity*price/per),amount))fail('quantity, unit price, divisor and extended amount do not reconcile');
      if(terms!=='NET')fail('item pricing terms are unsupported');
      const rate=taxRate(taxCode),gstAmount=r2(amount*rate);
      if(amount===0){
        if(code!=='FBPUP'||!/^FREIGHT\s*-\s*PICK UP$/i.test(description)||price!==0||quantity!==1||per!==1)fail('a zero-value product row needs review');
        skipped++;continue;
      }
      const unitCost=price/per;
      if(Math.abs(unitCost-Number(unitCost.toFixed(4)))>1e-9)fail('a converted unit price needs more than four decimal places');
      out.push({...mk(code+' '+description+(per!==1?' [quoted $'+price.toFixed(2)+' per '+per+']':''),quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:rate===.1?'GST Applied':'No GST Applied',supplierRef:reference,documentMetadata:{supplier:'Austain - Brisbane',quoteNumber:reference,date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')}});
    }
    if(body.some(i=>isNum(i.s)&&!inColumn(i,1)&&!assigned.has(i)))fail('an unassigned quantity, price or amount needs review');
    if(!out.length||!cents(r2(out.reduce((s,i)=>s+i.amount,0)),net)||!cents(r2(out.reduce((s,i)=>s+i.gstAmount,0)),gst))fail('item amounts and tax do not reconcile to the printed totals');
    log('Read Austain: '+out.length+' product line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Printed pricing units converted to each; '+skipped+' zero-value pickup freight row(s) excluded.');
    return out;
  }

  function parseAllAboutLifting(all) {
    const layout=liftingLayout(all);
    if(!layout)return null;
    const {rows,text,one,fail,scale,bounds,header,footer,top,bottom}=layout;
    const abnRow=one(rows.filter(r=>/\bABN\s*:/i.test(text(r))),'supplier ABN');
    const abnText=text(abnRow).match(/\bABN\s*:\s*([\d\s]+)$/i);
    if(!abnText||abnText[1].replace(/\s/g,'')!=='87165626148')fail('supplier ABN changed or unreadable');
    const invoice=text(one(rows.filter(r=>/\bTax Invoice\s*#/i.test(text(r))),'invoice number')).match(/\bTax Invoice\s*#\s*:\s*(\d+)$/i);
    if(!invoice)fail('invoice number is unreadable');
    const dateHeading=one(header.t.filter(i=>/^DATE$/i.test(i.s)),'date heading');
    const dateValues=all.filter(i=>i.y<header.y-4*scale&&i.y>header.y-37*scale&&Math.abs(i.x-dateHeading.x)<35*scale&&/^\d{2}\/\d{2}\/\d{4}$/.test(i.s));
    const date=one(dateValues,'invoice date').s,[day,month,year]=date.split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('invoice date is invalid');
    const footerRows=rows.filter(r=>r.y<=footer.y+3*scale);
    const printed=(label,re)=>{
      const row=one(footerRows.filter(r=>re.test(text({...r,t:r.t.filter(i=>i.x>bounds[3])}))),'printed '+label);
      const value=one(row.t.filter(i=>i.x>bounds[4]&&i.x<bounds[5]&&/^\$?\d[\d,]*\.\d{2}$/.test(i.s)),'printed '+label+' value');
      return num(value.s);
    };
    const net=printed('sale amount',/^SALE\s*AMT\s+\$?[\d,.]+$/i),freight=printed('freight',/^FREIGHT\s+\$?[\d,.]+\s+GST$/i),gst=printed('GST',/^GST\s+\$?[\d,.]+$/i),total=printed('total',/^TOTAL\s*AMT\s+\$?[\d,.]+$/i);
    if(freight!==0)fail('nonzero freight needs review');
    const body=all.filter(i=>i.y<top&&i.y>bottom&&i.x>=bounds[0]-3*scale&&i.x<bounds[6]+3*scale);
    const column=(i,n)=>i.x>=bounds[n]&&i.x<bounds[n+1];
    const amounts=body.filter(i=>column(i,4)&&/^\$?\d[\d,]*\.\d{2}$/.test(i.s)).sort((a,b)=>b.y-a.y);
    if(!amounts.length)fail('no product amounts found');
    const out=[],assigned=new Set();
    for(let n=0;n<amounts.length;n++){
      const anchor=amounts[n],row=body.filter(i=>Math.abs(i.y-anchor.y)<3*scale);
      const value=(col,label)=>{
        const cell=one(row.filter(i=>column(i,col)),label);assigned.add(cell);
        if(!isNum(cell.s))fail(label+' is unreadable');return num(cell.s);
      };
      const quantity=value(0,'printed quantity'),rate=value(3,'unit price'),amount=num(anchor.s);
      if(quantity<=0||quantity>1e6||rate<0||amount<=0||!cents(r2(quantity*rate),amount))fail('printed quantity, unit price and extended amount do not reconcile');
      const tax=one(row.filter(i=>column(i,5)),'item tax');
      if(tax.s!=='GST')fail('an item tax marker is missing or unsupported');
      const lower=n+1<amounts.length?amounts[n+1].y+3*scale:bottom;
      const detailRows=rowsOf(body.filter(i=>i.y<anchor.y+3*scale&&i.y>lower));
      const detail=[];let previous=anchor.y;
      for(const continuation of detailRows){
        if(Math.abs(continuation.y-anchor.y)<3*scale){detail.push(...continuation.t);continue;}
        if(previous-continuation.y>18*scale||continuation.t.some(i=>column(i,0)||column(i,3)||column(i,4)||column(i,5)))break;
        if(!continuation.t.some(i=>column(i,1)||column(i,2)))break;
        detail.push(...continuation.t);previous=continuation.y;
      }
      const joined=col=>text({t:detail.filter(i=>column(i,col)).sort((a,b)=>b.y-a.y||a.x-b.x)});
      const code=joined(1),description=joined(2);
      if(!code||!description||!row.some(i=>column(i,1))||!row.some(i=>column(i,2)))fail('a product code or description is missing');
      assigned.add(anchor);
      const gstAmount=r2(amount*.1);
      out.push({...mk(code+' '+description,quantity,rate,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',supplierRef:invoice[1],documentMetadata:{supplier:'All About Lifting & Safety Pty Ltd',invoiceNumber:invoice[1],date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')}});
    }
    // Receipt/payment text is left of the numeric product columns. Every price
    // or extended amount inside the product grid must belong to a parsed row.
    if(body.some(i=>(column(i,3)||column(i,4))&&isNum(i.s)&&!assigned.has(i)))fail('an unassigned product amount needs review');
    const sum=r2(out.reduce((s,i)=>s+i.amount,0)),taxSum=r2(out.reduce((s,i)=>s+i.gstAmount,0));
    if(!cents(sum,net)||!cents(taxSum,gst)||!cents(r2(net+gst),total))fail('product charges, GST and printed totals do not reconcile');
    log('Read All About Lifting: '+out.length+' product line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Receipt and contact notes excluded.');
    return out;
  }

  function parseQLeaveInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^ABN:\s*89586619186$/i.test(clean(i.s))||/^finance@qleave\.qld\.gov\.au$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the QLeave invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},used=new Set();
    const financial=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b|\d\s*%/.test(clean(s));
    const extraClaim=s=>financial(s)||/\b(?:charges?|prices?|costs?|fees?|handling|surcharge|freight|extra charges?|additional charges?|discount|subtotal|invoice total|amount payable|amount owing)(?=\b|\d)\D{0,30}\d/i.test(clean(s));
    const money=(i,label)=>{const s=clean(i.s);if(!/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed dollar amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(i);return n;};
    const calendar=(s,label)=>{const m=clean(s).match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/),months=['January','February','March','April','May','June','July','August','September','October','November','December'];if(!m)fail(label+' is invalid');const month=months.findIndex(v=>v.toLowerCase()===m[2].toLowerCase()),d=new Date(Date.UTC(+m[3],month,+m[1]));if(month<0||d.getUTCFullYear()!==+m[3]||d.getUTCMonth()!==month||d.getUTCDate()!==+m[1])fail(label+' is not a calendar date');return m[3]+'-'+String(month+1).padStart(2,'0')+'-'+m[1].padStart(2,'0');};
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);if(pages.length!==2||pages[0]!==1||pages[1]!==2)fail('the supported two-page notice is incomplete');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const frames=pages.map(page=>{
      const items=all.filter(i=>i.page===page),find=(re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
      const title=find(/^Tax Invoice$/i,'tax invoice title'),notice=find(/^Notice of Unpaid Levies$/i,'levy notice title'),industry=find(/^Building and Construction Industry$/i,'industry heading'),act=find(/^\(Portable Long Service Leave\) Act 1991$/i,'long service leave act'),safety=find(/^Work Health and Safety Act 2011$/i,'safety act'),abn=find(/^ABN:/i,'supplier ABN'),footer=one(items.filter(i=>i.y<75&&i.x>480&&/^\d+$/.test(clean(i.s))),'page number');
      if(clean(abn.s)!=='ABN: 89586619186'||clean(footer.s)!==String(page)||!(title.y>notice.y&&notice.y>industry.y&&industry.y>act.y&&act.y>safety.y)||Math.abs(abn.y-notice.y)>3)fail('page identity, supplier ABN or page number changed');
      [title,notice,industry,act,safety,abn,footer].forEach(i=>used.add(i));return{page,items,find,footer,safety};
    });
    const first=frames[0],terms=frames[1],items=first.items,find=first.find,rowAt=h=>items.filter(i=>Math.abs(i.y-h.y)<2).sort((a,b)=>a.x-b.x);
    const field=(head,left,right,label)=>{const a=rowAt(head).filter(i=>i.x>=left&&i.x<right);if(a.some((i,n)=>a.slice(0,n).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5)))fail(label+' contains duplicated source fragments');return a;};
    const code=(tokens,re,label)=>{const value=tokens.map(i=>clean(i.s)).join('').replace(/\s+/g,'');if(!tokens.length||!re.test(value))fail(label+' is incomplete or unreadable');tokens.forEach(i=>used.add(i));return value;};
    const dateHead=find(/^Date:$/i,'invoice date heading'),dueHead=find(/^Due Date:$/i,'due date heading'),invoiceHead=find(/^Invoice$/i,'invoice number heading'),invoiceNo=one(rowAt(invoiceHead).filter(i=>/^No:$/i.test(clean(i.s))&&i.x>invoiceHead.x+invoiceHead.w),'invoice number label'),levyHead=find(/^Levy No:$/i,'levy number heading');
    if(!(dateHead.y>invoiceHead.y&&invoiceHead.y>dueHead.y&&Math.abs(levyHead.y-invoiceHead.y)<2&&levyHead.x<invoiceHead.x&&invoiceNo.x>invoiceHead.x))fail('invoice identity or date heading order changed');
    const invoice=code(field(invoiceHead,invoiceNo.x+invoiceNo.w+3,570,'invoice number'),/^INV-\d{8}$/i,'invoice number'),levy=code(field(levyHead,levyHead.x+levyHead.w+3,invoiceHead.x-3,'levy number'),/^S-\d{7}$/i,'levy number');
    const dateValue=one(field(dateHead,dateHead.x+dateHead.w+3,570,'invoice date'),'invoice date'),dueValue=one(field(dueHead,dueHead.x+dueHead.w+3,570,'due date'),'due date'),date=calendar(dateValue.s,'invoice date'),dueDate=calendar(dueValue.s,'due date');if(dueDate<date)fail('the due date precedes the invoice date');[dateValue,dueValue].forEach(i=>used.add(i));
    const sourceField=(re,label)=>{const head=find(re,label+' heading'),value=one(field(head,head.x+head.w+3,360,label),label);if(extraClaim(value.s)||!clean(value.s)||clean(value.s).length>250)fail(label+' contains an unsupported financial claim');used.add(value);return clean(value.s);};
    const sourcePurchaseOrderNumber=sourceField(/^Purchase Order No:$/i,'source purchase order'),sourceProjectAddress=sourceField(/^Project Address:$/i,'source project address');sourceField(/^Description:$/i,'source description');
    const refHead=find(/^Your Reference$/i,'source reference heading'),colon=one(rowAt(refHead).filter(i=>clean(i.s)===':'&&i.x>refHead.x+refHead.w-2),'source reference colon'),refValue=one(field(refHead,colon.x+colon.w+3,360,'source reference'),'source reference');if(extraClaim(refValue.s)||!clean(refValue.s)||clean(refValue.s).length>120)fail('source reference contains an unsupported financial claim');used.add(refValue);const sourceReference=clean(refValue.s);
    const h={description:find(/^Description$/i,'description column'),rate:find(/^Rate$/i,'rate column'),gst:one(items.filter(i=>/^GST$/i.test(clean(i.s))&&i.y>450),'GST column'),total:find(/^Total$/i,'total column')};
    if(Object.values(h).some((v,n,a)=>Math.abs(v.y-h.description.y)>2||n&&v.x<=a[n-1].x)||refHead.y<=h.description.y)fail('levy table column positions changed');Object.values(h).forEach(i=>used.add(i));
    const summaryNames=['Total Amount Payable','Amount Paid','GST','Total Amount Owing'],summary=summaryNames.map(label=>one(items.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()&&i.y<h.description.y-20),label+' heading'));
    if(summary.some((v,n,a)=>n&&v.y>=a[n-1].y))fail('financial summary order changed');const totals=summary.map((head,n)=>{used.add(head);return money(one(rowAt(head).filter(i=>i.x>head.x+head.w+3),summaryNames[n]+' amount'),summaryNames[n]);}),[payable,paid,gstTotal,owing]=totals;
    if(payable<=0||paid>payable||gstTotal!==0||!cents(r2(payable-paid),owing))fail('printed payable, payment, zero GST and balance do not reconcile');
    const body=items.filter(i=>i.y<h.description.y-3&&i.y>summary[0].y+3),anchors=body.filter(i=>i.x<h.description.x-8&&/^[A-Z]{2,8}$/.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[],codes=new Set();if(anchors.length!==3)fail('three complete levy rows are required');
    for(const anchor of anchors){
      const row=body.filter(i=>Math.abs(i.y-anchor.y)<2).sort((a,b)=>a.x-b.x),label=clean(anchor.s),description=one(row.filter(i=>i.x>=h.description.x-3&&i.x<h.rate.x-35),'levy description'),rate=one(row.filter(i=>i.x>=h.rate.x-35&&i.x<h.gst.x-15),'printed levy percentage'),tax=one(row.filter(i=>i.x>=h.gst.x-15&&i.x<h.total.x-35),'levy GST'),amountCell=one(row.filter(i=>i.x>=h.total.x-35),'levy amount');
      if(!['PLSL','DWHS','BCTF'].includes(label)||codes.has(label)||extraClaim(description.s)||!clean(description.s))fail('a levy code or description is invalid, duplicated or monetary');const rateMatch=clean(rate.s).match(/^(\d+(?:\.\d{1,4})?)%$/);if(!rateMatch||Number(rateMatch[1])<=0||Number(rateMatch[1])>100)fail('the printed percentage rate is unreadable');const gstAmount=money(tax,'levy GST'),amount=money(amountCell,'levy amount');if(gstAmount!==0||amount<=0)fail('each levy must have a positive printed amount and explicit zero GST');[anchor,description,rate].forEach(i=>used.add(i));codes.add(label);
      out.push({...mk(label+' '+clean(description.s)+' (levy rate '+clean(rate.s)+')',1,amount,'EA'),amount,gstAmount:0,grossAmount:amount,tax:'No GST Applied',supplierRef:invoice});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned levy rate, amount or product token needs review');if(!cents(r2(out.reduce((s,i)=>s+i.amount,0)),payable))fail('printed levy charges do not match the total payable');
    const paymentHead=find(/^Payment Options$/i,'payment section'),email=find(/^finance@qleave\.qld\.gov\.au$/i,'supplier finance email');if(!(summary[3].y>paymentHead.y&&paymentHead.y>email.y&&email.y>first.footer.y))fail('payment section order changed');used.add(email);
    const paymentRef=find(/^Reference:$/i,'payment levy reference'),paymentLevy=code(field(paymentRef,paymentRef.x+paymentRef.w+2,300,'payment levy reference'),/^S-\d{7}$/i,'payment levy reference');if(paymentLevy!==levy)fail('the payment levy reference disagrees with the notice levy number');
    const accountHead=find(/^Account Name$/i,'supplier account identity'),accountItems=rowAt(accountHead).filter(i=>i.x>=accountHead.x&&i.x<300),account=clean(accountItems.map(i=>i.s).join(' '));if(!/^Account Name\s*:\s*Q\s*Leave$/i.test(account))fail('supplier payment identity changed');accountItems.forEach(i=>used.add(i));
    const termsHead=terms.find(/^Terms and Conditions$/i,'terms section');if(!(terms.safety.y>termsHead.y&&termsHead.y>terms.footer.y))fail('terms section positions changed');const sectionDefs=[['68',/^Offence for failure to pay levy$/i],['74',/^Liability for levy$/i],['84',/^Interest on, and extension of time for payment of, levy$/i],['85',/^Recovery of levy$/i]];let previous=termsHead.y;
    for(const [number,re]of sectionDefs){const head=terms.find(re,'statutory terms heading'),numberCell=one(terms.items.filter(i=>Math.abs(i.y-head.y)<2&&i.x<head.x&&clean(i.s)===number),'statutory section number');if(!(head.y<previous&&head.y>terms.footer.y))fail('statutory terms sections changed');previous=head.y;used.add(numberCell);}
    for(const i of terms.items){if(extraClaim(i.s)||/^(?:Description|Rate|GST|Total|Subtotal|Amount Paid|Total Amount Payable|Total Amount Owing|Invoice No:|Tax Invoice Number|PLSL|DWHS|BCTF)$/i.test(clean(i.s)))fail('the terms page contains an unsupported financial claim or charge table');}
    if(all.some(i=>!used.has(i)&&extraClaim(i.s)))fail('an unassigned header, payment, footer or terms amount needs review');
    const documentMetadata={supplier:'QLeave',supplierAbn:'89586619186',invoiceNumber:invoice,levyNumber:levy,date,dueDate,sourceReference,sourcePurchaseOrderNumber,sourceProjectAddress,documentType:'Tax Invoice'};out.forEach(i=>i.documentMetadata=documentMetadata);
    log('Read QLeave: '+out.length+' separate levy charge(s); $'+payable.toFixed(2)+' with $0.00 GST. Printed flat amounts retained; statutory percentages are descriptive only. Invoice '+invoice+' is distinct from levy '+levy+'. Terms, payment details and statutory penalties are not billed PO lines.');return out;
  }

  function parseLakesidePowderInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Lakeside Powder Coating Pty Ltd$/i.test(clean(i.s))||/^46674806145$/.test(clean(i.s))||/^admin@lspowder\.com$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Lakeside Powder Coating invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),used=new Set();
    const financial=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b/.test(clean(s)),detailMoney=s=>financial(s)||/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(s)&&/\d/.test(s);
    const money=(i,label)=>{const s=clean(i.s).replace(/^\$\s*/,'');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const v=num(s);if(!Number.isFinite(v)||v>1e8)fail(label+' is outside the supported range');used.add(i);return v;};
    const calendar=(s,label)=>{const m=clean(s).match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/),months=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];if(!m)fail(label+' is invalid');const month=months.indexOf(m[2].toUpperCase()),d=new Date(Date.UTC(+m[3],month,+m[1]));if(month<0||d.getUTCFullYear()!==+m[3]||d.getUTCMonth()!==month||d.getUTCDate()!==+m[1])fail(label+' is not a calendar date');return m[3]+'-'+String(month+1).padStart(2,'0')+'-'+m[1].padStart(2,'0');};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only one complete text-bearing invoice page is supported');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const title=find(/^Tax Invoice$/i,'tax invoice title'),supplier=find(/^Lakeside Powder Coating Pty Ltd$/i,'supplier name'),abnHead=find(/^ABN:$/i,'supplier ABN heading'),abnValue=one(all.filter(i=>Math.abs(i.y-abnHead.y)<2&&i.x>abnHead.x+abnHead.w+2),'supplier ABN');if(clean(abnValue.s)!=='46674806145'||!(title.y>supplier.y&&supplier.y>abnHead.y))fail('supplier ABN or header positions changed');used.add(abnValue);find(/^admin@lspowder\.com$/i,'supplier email');
    const dueDateHead=find(/^Due date$/i,'due date heading'),dateHead=find(/^Issue date$/i,'issue date heading'),invoiceHead=find(/^Invoice number$/i,'invoice number heading'),dueHeads=all.filter(i=>/^Amount due$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y);if(dueHeads.length!==2)fail('the repeated amount due headings are missing or duplicated');const [topDueHead,bottomDueHead]=dueHeads;
    const header=[topDueHead,dueDateHead,dateHead,invoiceHead];if(header.some((i,n,a)=>Math.abs(i.y-dateHead.y)>2||n&&i.x<=a[n-1].x))fail('invoice identity or date heading order changed');
    const below=(h,right,label)=>one(all.filter(i=>i.y<h.y-3&&i.y>h.y-28&&i.x>=h.x-2&&i.x<right-3),label),topDueValue=below(topDueHead,dueDateHead.x,'header amount due'),dueDateValue=below(dueDateHead,dateHead.x,'due date'),dateValue=below(dateHead,invoiceHead.x,'issue date'),invoiceValue=below(invoiceHead,620,'invoice number');
    const invoice=clean(invoiceValue.s);if(!/^(?=[A-Z0-9._/-]*\d)[A-Z0-9][A-Z0-9._/-]*(?:\s+[^$€£¥\r\n]+)?$/i.test(invoice)||invoice.length>180||detailMoney(invoice))fail('the full printed invoice identifier is invalid');[invoiceValue,dateValue,dueDateValue].forEach(i=>used.add(i));const date=calendar(dateValue.s,'issue date'),dueDate=calendar(dueDateValue.s,'due date');if(dueDate<date)fail('the due date precedes the issue date');const topDue=money(topDueValue,'header amount due');
    const referenceHead=find(/^Reference$/i,'source reference heading'),sourceReferenceValue=below(referenceHead,620,'source reference');if(detailMoney(sourceReferenceValue.s)||clean(sourceReferenceValue.s).length>200||referenceHead.y>=dateValue.y)fail('the source reference is ambiguous or monetary');used.add(sourceReferenceValue);const sourceReference=clean(sourceReferenceValue.s);
    const h={qty:find(/^Quantity$/i,'quantity column'),price:find(/^Price$/i,'price column'),amount:find(/^Amount$/i,'amount column')},summaryHeads=[find(/^Subtotal$/i,'subtotal heading'),find(/^Total GST 10%$/i,'GST heading'),find(/^Total$/i,'invoice total heading')];
    if(!(h.qty.x<h.price.x&&h.price.x<h.amount.x)||Object.values(h).some(i=>Math.abs(i.y-h.qty.y)>2)||!(referenceHead.y>h.qty.y&&h.qty.y>summaryHeads[0].y&&summaryHeads[0].y>summaryHeads[1].y&&summaryHeads[1].y>summaryHeads[2].y&&summaryHeads[2].y>bottomDueHead.y))fail('table columns or invoice total sections changed');
    const summaryMoney=(head,label)=>{used.add(head);return money(one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+3),label),label);},[net,gst,gross]=summaryHeads.map((head,n)=>summaryMoney(head,['subtotal','GST','invoice total'][n])),bottomDue=summaryMoney(bottomDueHead,'footer amount due');
    if(net<=0||gst<=0||!cents(r2(net*.1),gst)||!cents(r2(net+gst),gross)||!cents(topDue,bottomDue)||bottomDue>gross)fail('printed GST, total or repeated amount due do not reconcile');
    const top=h.qty.y-3,bottom=summaryHeads[0].y+3,body=all.filter(i=>i.y<top&&i.y>bottom),descRight=h.qty.x-10,priceLeft=(h.qty.x+h.qty.w+h.price.x)/2,amountLeft=(h.price.x+h.price.w+h.amount.x)/2,anchors=body.filter(i=>i.x>=amountLeft).sort((a,b)=>b.y-a.y);if(anchors.length!==3)fail('the zero-valued finish row and two priced rows are incomplete or ambiguous');
    const rows=anchors.map(anchor=>{const row=body.filter(i=>Math.abs(i.y-anchor.y)<2),q=one(row.filter(i=>i.x>=descRight&&i.x<priceLeft),'row quantity'),p=one(row.filter(i=>i.x>=priceLeft&&i.x<amountLeft),'row price');if(!/^\d+(?:\.\d{1,3})?$/.test(clean(q.s)))fail('a printed quantity is invalid');const quantity=num(q.s);if(!(quantity>0&&quantity<=1e6))fail('a printed quantity is outside the supported range');used.add(q);return{y:anchor.y,quantity,unitCost:money(p,'row price'),amount:money(anchor,'row amount')};});
    const [zero,coating,warranty]=rows;if(zero.unitCost!==0||zero.amount!==0||coating.unitCost<=0||coating.amount<=0||warranty.unitCost<=0||warranty.amount<=0||!Number.isInteger(warranty.quantity)||!cents(r2(coating.quantity*coating.unitCost),coating.amount)||!cents(r2(warranty.quantity*warranty.unitCost),warranty.amount))fail('the finish header or priced row quantities and charges do not reconcile');
    const left=body.filter(i=>i.x<descRight).sort((a,b)=>b.y-a.y||a.x-b.x),finishRows=left.filter(i=>i.y>zero.y-12&&i.y<zero.y+12);if(finishRows.length!==2)fail('the zero-priced finish description or spray-rate context is missing or duplicated');const [finish,context]=finishRows,rateMatch=clean(context.s).match(/^\$m\/2\s+Spray\s*=\s*\$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*m2\s*\+\s*GST$/i);if(!rateMatch||detailMoney(finish.s)||!(finish.y>zero.y&&context.y<zero.y)||!cents(num(rateMatch[1]),coating.unitCost))fail('the finish context does not establish the printed M2 coating rate');[finish,context].forEach(i=>used.add(i));
    const scope=left.filter(i=>i.y<context.y-3&&i.y>warranty.y+3);if(scope.length<2)fail('the coating scope and part references are missing');const [scopeHead,...parts]=scope;if(detailMoney(scopeHead.s)||/^\d+\s+\S/.test(clean(scopeHead.s)))fail('the coating scope heading is missing or monetary');
    const seen=new Set(),wrapped=parts.some(i=>/^\(Coat\b|^Min\s+Charge\b/i.test(clean(i.s)));
    if(wrapped){
      const side=one(parts.filter(i=>/^\(Coat ([12]) Sides? only\)$/i.test(clean(i.s))),'coated-side note'),minimum=one(parts.filter(i=>/^Min\s+Charge\b/i.test(clean(i.s))),'minimum coating charge');
      const minimumMatch=clean(minimum.s).match(/^Min\s+Charge\s+(\d+(?:\.\d{1,3})?)\s*m2$/i),floor=minimumMatch?num(minimumMatch[1]):NaN;
      if(!(floor>0&&floor<=1e6)||coating.quantity+1e-9<floor||parts[0]!==side||parts[parts.length-1]!==minimum)fail('the minimum charge, billed area or wrapped scope order is invalid');
      const pairs=parts.slice(1,-1);if(!pairs.length||pairs.length%2||pairs.length>200)fail('the wrapped part references and dimensions are incomplete');
      for(let n=0;n<pairs.length;n+=2){
        const code=clean(pairs[n].s),dimensions=clean(pairs[n+1].s).match(/^(\d+)\s*@\s*(\d+(?:\.\d+)?)\s*mm\s*[*x×]\s*(\d+(?:\.\d+)?)\s*mm$/i);
        if(!/^[A-Z][A-Z0-9]*-\d+$/i.test(code)||seen.has(code.toUpperCase())||!dimensions||![dimensions[1],dimensions[2],dimensions[3]].every(v=>Number(v)>0&&Number(v)<=1e6))fail('a wrapped part code, count or dimension is invalid or duplicated');
        seen.add(code.toUpperCase());
      }
      if(!(scopeHead.y>side.y&&coating.y<scopeHead.y&&coating.y>minimum.y))fail('the coating price is outside its wrapped minimum-charge scope');
    }else{
      for(const i of parts){const m=clean(i.s).match(/^(\d+)\s+([A-Z][A-Z0-9]*-\d+)$/i);if(!m||+m[1]<=0||+m[1]>1e6||seen.has(m[2].toUpperCase()))fail('a source part reference is invalid or duplicated');seen.add(m[2].toUpperCase());}
      if(!(scopeHead.y>parts[0].y&&coating.y<scopeHead.y&&coating.y>=parts[parts.length-1].y-2))fail('the coating price is outside its wrapped scope');
    }
    scope.forEach(i=>used.add(i));
    const warrantyHead=one(left.filter(i=>Math.abs(i.y-warranty.y)<2),'warranty description');if(!/^Warranty Documents & Test Panels$/i.test(clean(warrantyHead.s)))fail('the separate warranty/test-panel charge is unsupported');used.add(warrantyHead);
    if(body.some(i=>!used.has(i)))fail('an unassigned product, quantity or charge needs review');
    const coatingDescription=clean(scopeHead.s)+' — '+clean(finish.s)+'; spray $'+coating.unitCost.toFixed(2)+'/m2 + GST; parts: '+parts.map(i=>clean(i.s)).join('; '),out=[{...mk(coatingDescription,coating.quantity,coating.unitCost,'M2'),amount:coating.amount},{...mk(clean(warrantyHead.s),warranty.quantity,warranty.unitCost,'EA'),amount:warranty.amount}];
    out.forEach(i=>{i.gstAmount=r2(i.amount*.1);i.grossAmount=r2(i.amount+i.gstAmount);i.tax='GST Applied';i.gstCalculated=true;i.supplierRef=invoice;i.check='check';});const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));if(!cents(sum('amount'),net)||!cents(sum('gstAmount'),gst)||!cents(sum('grossAmount'),gross))fail('charged rows do not reconcile to the printed invoice totals');
    if(all.some(i=>!used.has(i)&&(detailMoney(i.s)||isNum(i.s))))fail('an unassigned header, footer or source note contains a financial claim');
    const documentMetadata={supplier:'Lakeside Powder Coating Pty Ltd',supplierAbn:'46674806145',invoiceNumber:invoice,date,dueDate,sourceReference,documentType:'Tax Invoice'};out.forEach(i=>i.documentMetadata=documentMetadata);
    log('Read Lakeside Powder Coating: '+out.length+' charged line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. The zero-priced finish header is descriptive only. Printed M2 coating quantity retained; part references are not a billed piece count.');return out;
  }


  function parseCoatesHireInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Coates Hire Operations Pty Limited$/i.test(clean(i.s))||/^ABN\s+99\s*074\s*126\s*971$/i.test(clean(i.s))||/^www\.coates\.com\.au$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Coates hire invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),used=new Set();
    const financial=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b/.test(clean(s)),detailMoney=s=>financial(s)||/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(s)&&/\d/.test(s);
    const money=(i,label)=>{const s=clean(i.s);if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(i);return n;};
    const stamp=(s,time=false)=>{const m=clean(s).match(time?/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/:/^(\d{2})\/(\d{2})\/(\d{4})$/);if(!m)fail('a date or hire time is unreadable');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1],time?+m[4]:0,time?+m[5]:0));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()!==+m[2]-1||d.getUTCDate()!==+m[1]||time&&(d.getUTCHours()!==+m[4]||d.getUTCMinutes()!==+m[5]))fail('a date or hire time is invalid');return{value:d.getTime(),iso:m[3]+'-'+m[2]+'-'+m[1]};};
    const beside=(head,label,right=840)=>one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+3&&i.x<right),label);
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page invoice is supported');
    if(clean(find(/^Page \d+ of \d+$/i,'page count').s)!=='Page 1 of 1')fail('the declared invoice page is incomplete');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    find(/^Coates Hire Operations Pty Limited$/i,'supplier name');const abn=find(/^ABN\b/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='99074126971')fail('supplier ABN changed');find(/^www\.coates\.com\.au$/i,'supplier website');
    const invoiceHead=find(/^Tax Invoice Number$/i,'invoice number heading'),invoiceValue=beside(invoiceHead,'invoice number'),dateHead=find(/^Invoice Date$/i,'invoice date heading'),dateValue=beside(dateHead,'invoice date'),scheduleHead=find(/^Hire Schedule No$/i,'hire schedule heading'),scheduleValue=beside(scheduleHead,'hire schedule number'),scheduleDateHead=find(/^Hire Schedule Date$/i,'hire schedule date heading'),scheduleDateValue=beside(scheduleDateHead,'hire schedule date');
    if(!/^\d+$/.test(clean(invoiceValue.s))||!/^\d+$/.test(clean(scheduleValue.s))||!(invoiceHead.y>dateHead.y&&dateHead.y>scheduleHead.y&&scheduleHead.y>scheduleDateHead.y))fail('invoice or hire schedule identity is invalid');[invoiceValue,dateValue,scheduleValue,scheduleDateValue].forEach(i=>used.add(i));const invoice=clean(invoiceValue.s),date=stamp(dateValue.s).iso,schedule=clean(scheduleValue.s),scheduleDate=stamp(scheduleDateValue.s).iso;
    const waiverHead=find(/^LTD Waiver$/i,'waiver setting'),weekHead=find(/^Site Days Chgd \/ Week$/i,'site charging week'),waiverValue=beside(waiverHead,'waiver setting value',weekHead.x-3),weekValue=beside(weekHead,'site charging days',weekHead.x+weekHead.w+28);if(!/^(Yes|No)$/i.test(clean(waiverValue.s))||!/^\d$/.test(clean(weekValue.s))||+weekValue.s<1||+weekValue.s>7)fail('waiver or site charging week is invalid');[waiverValue,weekValue].forEach(i=>used.add(i));
    const weekLegend=find(/^@ This product is charged \d+ days per week\.$/i,'charging week legend'),minimumLegend=find(/^\^ Minimum Hire Period has been appl(?:l)?ied for this product\.$/i,'minimum hire legend'),quotedLegend=find(/^QR - Quoted Rate$/i,'quoted rate legend'),paymentTerms=find(/^Payment Terms Strictly \d+ Days$/i,'payment terms');
    if(+clean(weekLegend.s).match(/charged (\d+)/i)[1]!==+weekValue.s)fail('charging week legend disagrees with the header');[weekLegend,minimumLegend,quotedLegend,paymentTerms].forEach(i=>used.add(i));
    const labels={hire:'Hire Charges',waiver:'LTD Waiver Charge',additional:'Additional Charges',net:'Price Excluding GST',gst:'GST',gross:'Invoice Total',paid:'Less Payment',due:'Total Amount Due'},summary=Object.fromEntries(Object.entries(labels).map(([key,label])=>[key,one(all.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),label+' heading')]));
    if(Object.values(summary).some((i,n,a)=>n&&i.y>=a[n-1].y))fail('financial summary order changed');const totals={};for(const[key,head]of Object.entries(summary)){used.add(head);totals[key]=money(beside(head,labels[key]+' amount'),labels[key]+' amount');}
    if(totals.hire<=0||totals.additional<=0||totals.net<=0||totals.gst<=0||!cents(r2(totals.hire+totals.waiver+totals.additional),totals.net)||!cents(r2(totals.net+totals.gst),totals.gross)||totals.paid>totals.gross||!cents(r2(totals.gross-totals.paid),totals.due)||(/^Yes$/i.test(waiverValue.s)?totals.waiver<=0:totals.waiver!==0))fail('printed charges, waiver setting, GST or remaining balance do not reconcile');
    const tokenHead=find(/^Token$/i,'payment token heading'),tokenRow=all.filter(i=>Math.abs(i.y-tokenHead.y)<2&&i.x>tokenHead.x+tokenHead.w+3),tokenValue=one(tokenRow.filter(i=>/^\d{4,6}X{4,12}\d{4}$/i.test(clean(i.s))),'masked payment token'),tokenAmount=one(tokenRow.filter(i=>i!==tokenValue),'token payment amount');if(!(summary.gross.y>tokenHead.y&&tokenHead.y>summary.paid.y)||!cents(money(tokenAmount,'token payment amount'),totals.paid))fail('token payment does not match the printed payment total');used.add(tokenHead);used.add(tokenValue);
    const heads={inv:/^Inv$/i,ha:/^HA$/i,qty:/^Qty$/i,description:/^Description$/i,pg:/^P G Code$/i,code:/^Item Code$/i,from:/^Hire Period From$/i,to:/^Hire Period To$/i,status:/^Status$/i,off:/^Off Hire No$/i,request:/^Request By$/i,days:/^Days\/Mths$/i,rate:/^Rate$/i,basis:/^Rate Desc$/i,adjusted:/^Adj Rate$/i,amount:/^Line Total$/i},h=Object.fromEntries(Object.entries(heads).map(([key,re])=>[key,find(re,key+' column')]));
    if(Object.values(h).some((i,n,a)=>Math.abs(i.y-h.inv.y)>8||n&&i.x<=a[n-1].x))fail('product table column order changed');
    const chargedHead=find(/^Chgd$/i,'charged period heading'),exHead=find(/^\(ex GST\)$/i,'line ex GST heading'),lineHead=find(/^Line Numbers$/i,'line number group');
    for(const re of[/^PRODUCT INFORMATION$/i,/^HIRE PERIOD INFORMATION$/i,/^PRICING INFORMATION$/i])find(re,'product information section');
    if(!(lineHead.y>h.inv.y&&chargedHead.y<h.days.y&&Math.abs(chargedHead.x-h.days.x)<12&&exHead.y<h.amount.y&&Math.abs(exHead.x-h.amount.x)<4&&scheduleDateHead.y>lineHead.y&&h.inv.y>summary.hire.y))fail('table heading bands changed');[...Object.values(h),chargedHead,exHead,lineHead].forEach(i=>used.add(i));
    const fields=Object.keys(h),bounds=[h.inv.x-8,h.ha.x-5,h.qty.x-5,h.description.x-3,h.pg.x-3,h.code.x-3,h.from.x-5,h.to.x-5,h.status.x-8,h.off.x-5,h.request.x-5,h.days.x-5,h.rate.x-12,h.basis.x-7,h.adjusted.x-5,h.amount.x-8,Infinity],column=i=>{let n=0;while(n+1<bounds.length&&i.x>=bounds[n+1])n++;return fields[n];},top=Math.min(chargedHead.y,exHead.y,h.inv.y)-3,bottom=summary.hire.y+3,body=all.filter(i=>i.y<top&&i.y>bottom),anchors=body.filter(i=>column(i)==='inv'&&/^\d+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[],categories={hire:0,additional:0};
    if(!anchors.length)fail('no complete billed item rows found');
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+4:bottom,block=body.filter(i=>i.y<anchor.y+4&&i.y>lower),row=block.filter(i=>Math.abs(i.y-anchor.y)<4),cell=(key,optional=false)=>{const a=row.filter(i=>column(i)===key&&!/^(@|QR|\^)$/.test(clean(i.s)));if(optional&&!a.length)return null;const i=one(a,'item '+key);used.add(i);return i;},count=(i,label)=>{if(!/^\d+$/.test(clean(i.s))||+i.s<=0||+i.s>1e6)fail(label+' is not a positive whole count');return +i.s;};
      used.add(anchor);if(+anchor.s!==n+1)fail('invoice line numbers are missing or duplicated');const quantity=count(cell('qty'),'equipment quantity'),code=cell('code'),descriptionItems=block.filter(i=>column(i)==='description').sort((a,b)=>b.y-a.y||a.x-b.x);
      if(!/^[A-Z0-9][A-Z0-9_./-]*$/i.test(clean(code.s))||!descriptionItems.length||!descriptionItems.some(i=>Math.abs(i.y-anchor.y)<2)||descriptionItems.some((i,k)=>detailMoney(i.s)||descriptionItems.slice(0,k).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5)))fail('an item code or description is missing, duplicated or monetary');descriptionItems.forEach(i=>used.add(i));
      const rate=money(cell('rate'),'item rate'),amount=money(cell('amount'),'item amount'),from=cell('from',true),to=cell('to',true),status=cell('status',true),days=cell('days',true),basis=cell('basis',true),pg=cell('pg',true),ha=cell('ha',true);if(rate<=0||amount<=0)fail('a billed rate or amount is not positive');let unitCost,details='',kind;
      if(from||to||status||days||basis||pg||ha){
        if(!from||!to||!status||!days||!basis||!pg||!ha||!/^\d+$/.test(clean(pg.s))||!/^Onhire$/i.test(clean(status.s)))fail('hire period, asset or status details are incomplete');count(ha,'hire agreement line');
        const start=stamp(from.s,true).value,finish=stamp(to.s,true).value,min=clean(basis.s).match(/^Min\s*(\d+)\s+Days$/i),dayText=clean(days.s);if(!min||!/^\d+\.\d{2}$/.test(dayText))fail('charged days or minimum daily basis is unsupported');const chargedDays=num(dayText),minimum=+min[1];
        if(!(finish>start&&minimum>0&&minimum<=1e5&&chargedDays===minimum&&finish-start<=minimum*86400000)||!cents(r2(quantity*chargedDays*rate),amount))fail('minimum hire days, daily rate and period charge do not reconcile');
        for(const[marker,key]of[['@','days'],['QR','rate'],['^','amount']]){const i=one(row.filter(i=>column(i)===key&&clean(i.s)===marker),'hire '+marker+' marker');used.add(i);}
        unitCost=r2(chargedDays*rate);details=' (PG '+clean(pg.s)+'; hire '+clean(from.s)+' to '+clean(to.s)+'; '+chargedDays+' days charged @ $'+rate.toFixed(2)+'/day; minimum '+minimum+' days; '+clean(status.s)+'; period price $'+unitCost.toFixed(2)+' each)';kind='hire';
      }else{if(!cents(r2(quantity*rate),amount))fail('additional quantity, rate and amount do not reconcile');unitCost=rate;kind='additional';}
      if(!cents(r2(quantity*unitCost),amount))fail('equipment quantity and period price do not reconcile');const gstAmount=r2(amount*.1);categories[kind]=r2(categories[kind]+amount);out.push({...mk(clean(code.s)+' '+clean(descriptionItems.map(i=>i.s).join(' '))+details,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:invoice});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned item quantity, period, marker or charge needs review');
    if(!cents(categories.hire,totals.hire)||!cents(categories.additional,totals.additional))fail('itemised hire and additional charges do not match their printed subtotals');
    if(totals.waiver){const gstAmount=r2(totals.waiver*.1);out.push({...mk(clean(summary.waiver.s),1,totals.waiver,'EA'),amount:totals.waiver,gstAmount,grossAmount:r2(totals.waiver+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:invoice});}
    const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));if(!cents(sum('amount'),totals.net)||!cents(sum('gstAmount'),totals.gst)||!cents(sum('grossAmount'),totals.gross))fail('item charges and waiver do not reconcile to all printed invoice totals');
    if(all.some(i=>!used.has(i)&&detailMoney(i.s)))fail('an unassigned header, footer, note or terms amount needs review');
    const documentMetadata={supplier:'Coates Hire Operations Pty Limited',supplierAbn:'99074126971',invoiceNumber:invoice,date,hireScheduleNumber:schedule,hireScheduleDate:scheduleDate,documentType:'Tax Invoice'};out.forEach(i=>i.documentMetadata=documentMetadata);
    log('Read Coates hire: '+out.length+' separate charge(s); $'+totals.net.toFixed(2)+' ex GST + $'+totals.gst.toFixed(2)+' GST = $'+totals.gross.toFixed(2)+'. Equipment quantity and printed minimum-period charge retained. Itemised environmental charge and summary-only LTD waiver counted once. Paid balance $'+totals.due.toFixed(2)+' is not the purchase total.');return out;
  }

  function parseTradeToolsInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^TradeTools Pty Ltd$/i.test(clean(i.s))||/^ABN\s+67\s*010\s*700\s*053$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the TradeTools invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},used=new Set();
    const financial=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b/.test(clean(s));
    const detailMoney=s=>/[$€£¥]/.test(s)||/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|total|price|deposit|balance)(?=\b|\d)/i.test(s)&&/\d/.test(s)||financial(clean(s).replace(/\b\d+(?:\.\d+)?\s*(?:Ah|mAh|V|W|kW|mm|cm|m|Lt|litres?|kg|bmt)\b/gi,''));
    const money=(item,label)=>{const s=clean(item.s).replace(/^\$\s*/,'');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const v=num(s);if(!Number.isFinite(v)||v>1e8)fail(label+' is outside the supported range');used.add(item);return v;};
    const calendar=s=>{const m=clean(s).match(/^(\d{2})-([A-Z]{3})-(\d{2})$/i),months=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];if(!m)fail('invoice date is invalid');const month=months.indexOf(m[2].toUpperCase()),year=2000+Number(m[3]),d=new Date(Date.UTC(year,month,Number(m[1])));if(month<0||d.getUTCFullYear()!==year||d.getUTCMonth()!==month||d.getUTCDate()!==Number(m[1]))fail('invoice date is not a calendar date');return year+'-'+String(month+1).padStart(2,'0')+'-'+m[1];};
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);if(!pages.length||pages.length>2||pages.some((p,n)=>p!==n+1))fail('only complete one- or two-page invoices are supported');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    let invoice='',date='';const out=[];
    for(const page of pages){
      const items=all.filter(i=>i.page===page),find=(re,label)=>one(items.filter(i=>re.test(clean(i.s))),label),beside=(head,label)=>one(items.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+3&&i.x<head.x+220),label);
      const pageMark=find(/^Page \d+ of \d+$/i,'page count');if(clean(pageMark.s)!=='Page '+page+' of '+pages.length)fail('declared invoice pages are incomplete');used.add(pageMark);
      const title=find(/^TAX INVOICE$/i,'tax invoice title'),supplier=find(/^TradeTools Pty Ltd$/i,'supplier name'),abn=find(/^ABN\s+\d[\d ]*$/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='67010700053')fail('supplier ABN changed');[title,supplier,abn].forEach(i=>used.add(i));
      const dateHead=find(/^Invoice Date:$/i,'invoice date heading'),dateValue=beside(dateHead,'invoice date'),invoiceHead=find(/^Invoice No:$/i,'invoice number heading'),invoiceValue=beside(invoiceHead,'invoice number');
      if(!(title.y>dateHead.y&&dateHead.y>invoiceHead.y)||!/^\d+$/.test(clean(invoiceValue.s)))fail('invoice identity or header positions changed');const thisDate=calendar(dateValue.s),thisInvoice=clean(invoiceValue.s);[dateHead,dateValue,invoiceHead,invoiceValue].forEach(i=>used.add(i));if(invoice&&(invoice!==thisInvoice||date!==thisDate))fail('repeated page invoice number or date disagrees');invoice=thisInvoice;date=thisDate;
      const h={code:find(/^Item Code$/i,'item code heading'),desc:find(/^Item Description$/i,'item description heading'),ordered:find(/^Ordered$/i,'ordered quantity heading'),shipped:find(/^Shipped$/i,'shipped quantity heading'),back:find(/^B\/Ord$/i,'backorder heading'),uom:find(/^UOM$/i,'unit heading'),price:find(/^Item Price Ex GST$/i,'unit price heading'),net:find(/^Line Total Ex GST$/i,'line net heading'),gross:find(/^Line Total Inc GST$/i,'line gross heading')};
      if(Object.values(h).some((v,n,a)=>Math.abs(v.y-h.code.y)>2||n&&v.x<=a[n-1].x)||invoiceHead.y<=h.code.y)fail('table headings or column order changed');Object.values(h).forEach(i=>used.add(i));
      const last=page===pages.length,summary=last?['Total Ex','GST','Total','Amount Due'].map(label=>one(items.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),label+' heading')):[],warranty=last?find(/^Please retain this invoice in case of any claim\b/i,'warranty section'):null;
      let tableBottom=pageMark.y+25;
      if(last){if(!(h.code.y>warranty.y&&warranty.y>summary[0].y&&summary.every((v,n,a)=>!n||v.y<a[n-1].y)))fail('product, warranty or total sections changed');tableBottom=warranty.y+3;}
      else{const continuation=find(/^Continued on next page \.\.\.$/i,'continuation footer');if(!(continuation.y>pageMark.y&&continuation.y<tableBottom))fail('continuation footer changed');used.add(continuation);if(items.some(i=>/^Total Ex$|^Amount Due$/i.test(clean(i.s))))fail('invoice totals precede the final page');}
      const tableTop=h.code.y-3,body=items.filter(i=>i.y<tableTop&&i.y>tableBottom),codeRight=h.code.x+h.code.w+25,descRight=h.ordered.x-8,anchors=body.filter(i=>i.x<codeRight&&/^[A-Z0-9][A-Z0-9._/-]*$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y);
      const boundaries=[h.ordered.x-8,h.shipped.x-8,h.back.x-8,h.uom.x-8,h.price.x-8,h.net.x-8,h.gross.x-8,Infinity];
      for(let n=0;n<anchors.length;n++){
        const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+2:tableBottom,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower),row=block.filter(i=>Math.abs(i.y-anchor.y)<2);used.add(anchor);
        const cell=(col,label)=>{const i=one(row.filter(i=>i.x>=boundaries[col]&&i.x<boundaries[col+1]),label);used.add(i);return i;},count=(i,label)=>{if(!/^\d+\.\d{2}$/.test(clean(i.s)))fail(label+' is invalid');const v=num(i.s);if(!Number.isInteger(v)||v<0||v>1e6)fail(label+' must be a whole item count');return v;};
        const ordered=count(cell(0,'ordered quantity'),'ordered quantity'),quantity=count(cell(1,'shipped quantity'),'shipped quantity'),back=count(cell(2,'backorder quantity'),'backorder quantity'),unit=cell(3,'unit');if(quantity<=0||ordered!==quantity||back!==0||!/^EACH$/i.test(clean(unit.s)))fail('ordered, shipped, backorder or unit fields require review');
        const unitCost=money(cell(4,'unit ex GST price'),'unit ex GST price'),net=money(cell(5,'line ex GST amount'),'line ex GST amount'),gross=money(cell(6,'line inclusive GST amount'),'line inclusive GST amount'),gstAmount=r2(gross-net);
        if(unitCost<=0||net<=0||gross<=net||!cents(r2(quantity*unitCost),net)||!cents(r2(gross/1.1),net)||!cents(r2(gross/11),gstAmount))fail('quantity, unit price, printed net or inclusive GST amounts do not reconcile');
        const detail=block.filter(i=>i.x>=codeRight&&i.x<descRight).sort((a,b)=>b.y-a.y||a.x-b.x),primary=detail.filter(i=>Math.abs(i.y-anchor.y)<2);if(primary.length!==1)fail('product description is missing or duplicated');let comment=false;const product=[];
        for(let k=0;k<detail.length;k++){const i=detail[k],s=clean(i.s);if(detailMoney(s)||detail.slice(0,k).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5))fail('product detail or unpriced comment contains an unsupported amount or duplicate');if(/^\*+$/.test(s)||/^(?:QUOTE REQUESTED BY\b|THIS\b.*\b(?:DOES NOT|KIT)\b|ETA\b)/i.test(s))comment=true;if(!comment)product.push(i);used.add(i);}
        if(!product.includes(primary[0]))fail('the priced product description was classified as an unpriced comment');
        out.push({...mk(clean(anchor.s)+' '+clean(product.map(i=>i.s).join(' ')),quantity,unitCost,'EA'),amount:net,gstAmount,grossAmount:gross,tax:'GST Applied',supplierRef:invoice});
      }
      for(const i of body.filter(i=>!used.has(i))){if(i.x<codeRight||i.x>=descRight||detailMoney(i.s))fail('an unassigned product, quantity or financial token needs review');used.add(i);}
      if(last){
        const totals=summary.map((head,n)=>{used.add(head);return money(beside(head,['subtotal','GST','total','amount due'][n]),['subtotal','GST','total','amount due'][n]);}),[net,gst,gross,due]=totals,sum=key=>r2(out.reduce((s,i)=>s+i[key],0));
        if(!out.length||!cents(sum('amount'),net)||!cents(sum('gstAmount'),gst)||!cents(sum('grossAmount'),gross)||!cents(r2(net+gst),gross)||due>gross)fail('product charges, GST, total or remaining amount due do not reconcile');
        const calculatedGst=r2(out.reduce((s,i)=>s+r2(i.amount*.1),0)),calculatedGross=r2(net+calculatedGst);
        if(!cents(calculatedGst,gst)){const audit='Supplier printed: $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. Rounded net-per-line GST: $'+calculatedGst.toFixed(2)+'; total $'+calculatedGross.toFixed(2)+'; difference '+(calculatedGross>=gross?'+':'')+r2(calculatedGross-gross).toFixed(2)+'. Printed inclusive-price GST reconciles; source quantities, prices and amounts are preserved. Check Nexvia GST totals before saving.';out.forEach(i=>i.taxReviewNote=audit);log('TAX ROUNDING: '+audit);}
        log('Read TradeTools: '+out.length+' separate product line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. Printed inclusive amounts retained; remaining amount due $'+due.toFixed(2)+' is not the purchase total. Unpriced comments excluded.');
      }
    }
    if(all.some(i=>!used.has(i)&&detailMoney(i.s)))fail('an unassigned header, footer, comment or terms amount needs review');
    const documentMetadata={supplier:'TradeTools Pty Ltd',supplierAbn:'67010700053',invoiceNumber:invoice,date,documentType:'Tax Invoice'};out.forEach(i=>i.documentMetadata=documentMetadata);return out;
  }

  function csrProformaRows(items, tolerance=3) {
    const rows=[];
    for(const item of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){
      let row=rows.find(r=>Math.abs(r.y-item.y)<=tolerance);
      if(!row){row={y:item.y,t:[]};rows.push(row);}row.t.push(item);
    }
    for(const row of rows)row.t.sort((a,b)=>a.x-b.x);
    return rows;
  }

  function csrProformaClaim(all) {
    const text=csrProformaRows(all).map(r=>r.t.map(i=>i.s).join(' ')).join('\n');
    return /\bCSR\s+Gyprock\b/i.test(text)&&/\bProforma\b/i.test(text);
  }

  // The shaded CSR header and rules defeat a single sparse-text OCR pass.
  // Re-read the printed column cells; never infer or replace a digit.
  async function refineCsrGyprockProformaOcr(worker,canvas,first,page,scale,height) {
    if(!csrProformaClaim(first))return null;
    const fail=why=>{throw Error('Could not read the CSR Gyprock proforma: '+why+'. Try a clearer scan or enter the lines manually.');};
    const k=height/842.4,width=595.68*k,rows=csrProformaRows(first),text=r=>r.t.map(i=>i.s).join(' ');
    const due=rows.filter(r=>r.t.some(i=>/^Due$/i.test(i.s))&&r.t.some(i=>/^Total$/i.test(i.s)));
    const sub=rows.filter(r=>r.t.some(i=>/^Sub$/i.test(i.s))&&r.t.some(i=>/^Total$/i.test(i.s))&&r.t.some(i=>i.x>width*.7));
    const payable=rows.filter(r=>/\bTotal Payable\b/i.test(text(r)));
    if(due.length!==1||sub.length!==1||payable.length!==1)fail('the amount-due or subtotal registration is missing or duplicated');
    const codes=first.filter(i=>i.x>width*.085&&i.x<width*.17&&i.y<due[0].y-20*k&&i.y>sub[0].y+5*k&&/^\d{4,10}\.?$/.test(i.s));
    if(!codes.length)fail('no product-code row can register the scanned table');
    const bodyTop=Math.round((height-Math.max(...codes.map(i=>i.y)))/k-8)*k,bodyBottom=Math.round((height-Math.min(...codes.map(i=>i.y)))/k+8)*k,headTop=bodyTop-31*k;
    if(!(bodyTop>height*.35&&bodyTop<height*.55&&bodyBottom>bodyTop&&bodyBottom<height-sub[0].y))fail('the scanned table position is inconsistent');
    const regions=[];
    const add=(region,left,top,w,h,psm=11,clean=false)=>regions.push({region,left:left*k,top,width:w*k,height:h,psm,clean});
    const headings=[['code',58,38,0,28],['description',99,185,2,26],['billing',288,53,4,26],['pricing',343,43,4,26],['price',389,45,4,26],['subtotal',436,48,5,25],['freight',487,39,5,25],['total',529,61,6,27]];
    for(const [name,left,w,dy,h]of headings)add('head:'+name,left,headTop+dy*k,w,h*k,6,true);
    const columns=[['code',57,39,11],['description',96,191,11],['billing',287,55,11],['pricing',342,46,6],['price',388,47,11],['subtotal',435,50,11],['freight',485,42,6],['total',527,65,11]];
    for(const[name,left,w,psm]of columns)add('body:'+name,left,bodyTop,w,bodyBottom-bodyTop,psm);
    const summaryTop=bodyBottom+k,summaryBottom=height-payable[0].y+5*k;
    add('summary',381,summaryTop,212,summaryBottom-summaryTop,6,true);
    add('amountdue',447,Math.round((height-due[0].y)/k-12)*k,143,43*k,6,true);
    const tableRect={left:56*k,right:593*k,top:headTop,bottom:bodyBottom},summaryRect={left:381*k,right:593*k,top:summaryTop,bottom:summaryBottom};
    const dueRect=regions[regions.length-1],inRect=(i,r)=>i.x>=r.left-2*k&&i.x<(r.right??r.left+r.width)+2*k&&height-i.y>=r.top-2*k&&height-i.y<=r.bottom+2*k;
    const out=first.filter(i=>!inRect(i,tableRect)&&!inRect(i,summaryRect)&&!inRect(i,{...dueRect,bottom:dueRect.top+dueRect.height}));
    log('OCR: reading the shaded CSR Gyprock proforma table column by column.');
    try{
      for(const r of regions){
        if(r.width<=0||r.height<=0||r.left<0||r.top<0||r.left+r.width>width+2||r.top+r.height>height)fail('a registered table crop lies outside the page');
        await worker.setParameters({tessedit_pageseg_mode:String(r.psm)});
        let result;
        if(!r.clean){
          result=await worker.recognize(canvas,{rectangle:{left:Math.round(r.left*scale),top:Math.round(r.top*scale),width:Math.round(r.width*scale),height:Math.round(r.height*scale)}});
          for(const line of result.data.lines||[])for(const word of line.words||[]){
            const s=word.text.trim(),w=(word.bbox.x1-word.bbox.x0)/scale,h=(word.bbox.y1-word.bbox.y0)/scale,x=word.bbox.x0/scale;
            const ruling=!/\d/.test(s)&&((w>15*k&&h<3*k)||(/^[ABEIJil]+$/.test(s)&&w>h*4)||(h>10*k&&w<2*k&&(Math.abs(x-r.left)<3*k||Math.abs(x+w-r.left-r.width)<3*k)));
            if(s)out.push({page,x,y:height-(r.region==='summary'?line.bbox.y1:word.bbox.y1)/scale,w,s,csrProformaRegion:r.region,csrProformaRule:ruling});
          }
        }else{
          const crop=document.createElement('canvas'),factor=2,pad=30;
          try{
            crop.width=Math.round(r.width*scale*factor)+pad*2;crop.height=Math.round(r.height*scale*factor)+pad*2;
            const ctx=crop.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,crop.width,crop.height);ctx.drawImage(canvas,r.left*scale,r.top*scale,r.width*scale,r.height*scale,pad,pad,r.width*scale*factor,r.height*scale*factor);
            const pixels=ctx.getImageData(0,0,crop.width,crop.height),src=new Uint8ClampedArray(pixels.data);
            for(let y=2;y<crop.height-2;y++)for(let x=2;x<crop.width-2;x++){
              let sum=0;for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)sum+=src[((y+dy)*crop.width+x+dx)*4];
              const v=sum/25<155?0:255;for(let c=0;c<3;c++)pixels.data[(y*crop.width+x)*4+c]=v;
            }
            ctx.putImageData(pixels,0,0);result=await worker.recognize(crop);
            for(const line of result.data.lines||[])for(const word of line.words||[]){
              const s=word.text.trim();if(s)out.push({page,x:r.left+(word.bbox.x0-pad)/(scale*factor),y:height-r.top-((r.region==='summary'?line.bbox.y1:word.bbox.y1)-pad)/(scale*factor),w:(word.bbox.x1-word.bbox.x0)/(scale*factor),s,csrProformaRegion:r.region});
            }
          }finally{crop.width=0;crop.height=0;}
        }
      }
    }finally{await worker.setParameters({tessedit_pageseg_mode:'11'});}
    return out;
  }

  function parseCsrGyprockProforma(all) {
    if(!csrProformaClaim(all))return null;
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim(),fail=why=>{throw Error('Could not read the CSR Gyprock proforma: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const grid=s=>/^[|{}\[\];:_—~=-]+$/.test(clean(s))||/^[A-Za-z]{0,2}[-_—|]{2,}[A-Za-z]{0,2}$/.test(clean(s)),strip=s=>clean(s).replace(/^[|{\[]+|[|}\];]+$/g,'').trim();
    const join=a=>csrProformaRows(a.filter(i=>!grid(i.s)&&!i.csrProformaRule),3).map(r=>r.t.map(i=>strip(i.s)).join(' ')).join(' ').replace(/\s+/g,' ').trim();
    const physical=s=>clean(s).replace(/\b\d+(?:\.\d+)?\s*(?:bmt|mm|cm|m)\b/gi,''),financial=s=>/[$€£¥]\s*-?\s*\d|\b\d[\d,]*\.\d+\b/.test(physical(s));
    const chargeClaim=s=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|additional\s*charges?)(?=\b|\d)/i.test(s);
    const used=new Set(),rows=csrProformaRows(all),text=r=>join(r.t),findRow=(re,label,filter=()=>true)=>one(csrProformaRows(all.filter(filter)).filter(r=>re.test(text(r))),label);
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page proforma is supported');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|RMB|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs manual review');
    const title=findRow(/^Proforma Invoice$/i,'proforma title',i=>i.x<300);title.t.forEach(i=>used.add(i));
    const supplier=findRow(/^CSR Gyprock$/i,'supplier name');supplier.t.forEach(i=>used.add(i));
    const abn=findRow(/^ABN\b/i,'supplier ABN');if(!/^ABN\s+\d+(?:\s+\d+)*$/.test(text(abn))||text(abn).replace(/\D/g,'')!=='55008631356')fail('supplier ABN changed');abn.t.forEach(i=>used.add(i));
    const pagination=findRow(/^Page \d+ of \d+$/i,'page count',i=>i.x<130);if(text(pagination)!=='Page 1 of 1')fail('the declared proforma page is incomplete');pagination.t.forEach(i=>used.add(i));
    const order=findRow(/^Sales Order:/i,'sales order field',i=>i.x<300),orderMatch=text(order).match(/^Sales Order:\s*(\d+)$/i);if(!orderMatch)fail('the supplier sales order number is incomplete');order.t.forEach(i=>used.add(i));
    const dateRow=findRow(/^Date:/i,'document date',i=>i.x<280),dateMatch=text(dateRow).match(/^Date:\s*(\d{1,2}) ([A-Za-z]+) (\d{4})$/i);if(!dateMatch)fail('the document date is invalid');
    const months=['January','February','March','April','May','June','July','August','September','October','November','December'],month=months.findIndex(m=>m.toLowerCase()===dateMatch[2].toLowerCase()),calendar=new Date(Date.UTC(+dateMatch[3],month,+dateMatch[1]));
    if(month<0||calendar.getUTCFullYear()!==+dateMatch[3]||calendar.getUTCMonth()!==month||calendar.getUTCDate()!==+dateMatch[1])fail('the document date is not a calendar date');dateRow.t.forEach(i=>used.add(i));
    if(!(title.y>order.y&&order.y>dateRow.y))fail('the proforma identity fields changed order');
    const metadata={supplier:'CSR Gyprock',supplierAbn:'55008631356',orderNumber:orderMatch[1],date:dateMatch[3]+'-'+String(month+1).padStart(2,'0')+'-'+dateMatch[1].padStart(2,'0'),documentType:'Proforma Invoice'};
    const region=name=>all.filter(i=>i.csrProformaRegion===name),expected={code:'Product Code',description:'Product Description',billing:'Billing Quantity',pricing:'Pricing Quantity',price:'Unit price',subtotal:'Sub-Total',freight:'Freight',total:'Total (Excl.GST)'};
    const heads={};
    for(const[name,label]of Object.entries(expected)){
      const words=region('head:'+name);if(!words.length)fail('the '+name+' heading needs the local OCR column pass');
      const labelText=join(words).replace(/[|,;:!]/g,'').replace(/\s*\.\s*/g,'.');
      if(labelText.toLowerCase()!==label.toLowerCase())fail('the '+name+' column heading is unreadable or changed');words.forEach(i=>used.add(i));
      heads[name]={x:Math.min(...words.map(i=>i.x)),right:Math.max(...words.map(i=>i.x+i.w)),y:Math.min(...words.map(i=>i.y))};
    }
    const orderKeys=Object.keys(expected);if(orderKeys.some((name,n)=>n&&heads[name].x<=heads[orderKeys[n-1]].x))fail('the scanned table columns changed order');
    if(orderKeys.some((name,n)=>n&&Math.abs(heads[name].y-heads.code.y)>15))fail('the scanned table heading band is inconsistent');
    const bodies=Object.fromEntries(orderKeys.map(name=>[name,region('body:'+name)]));
    const numericCode=bodies.code.filter(i=>/^\d+$/.test(strip(i.s))).sort((a,b)=>b.y-a.y);if(!numericCode.length||numericCode.length>100)fail('no complete billed product rows found');
    const out=[],tableTop=Math.max(...numericCode.map(i=>i.y))+10,tableBottom=Math.min(...numericCode.map(i=>i.y))-14;
    for(let n=0;n<numericCode.length;n++){
      const anchor=numericCode[n],upper=n?anchor.y+5:tableTop,lower=n+1<numericCode.length?numericCode[n+1].y+3:tableBottom;
      const take=name=>bodies[name].filter(i=>i.y<upper&&i.y>lower&&!grid(i.s)&&!i.csrProformaRule);
      const count=(name,label)=>{const words=take(name),combined=join(words).replace(/\s+/g,'');
        if(!/^\d+(?:\.\d+)?EA$/i.test(combined))fail(label+' is missing, duplicated or not EA');const quantity=Number(combined.replace(/EA$/i,''));
        if(!(quantity>0&&quantity<=1e6&&Number.isInteger(quantity)))fail(label+' is outside the supported range');words.forEach(i=>used.add(i));return quantity;};
      const money=(name,label)=>{const words=take(name),value=one(words,label),s=strip(value.s);
        if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must contain exactly one printed cent value');words.forEach(i=>used.add(i));const v=num(s);if(!(v>=0&&v<=1e8))fail(label+' is invalid');return v;};
      const billed=count('billing','billing quantity'),quantity=count('pricing','pricing quantity');if(billed!==quantity)fail('billing and pricing EA quantities differ');
      const unitCost=money('price','unit price'),sub=money('subtotal','line subtotal'),freight=money('freight','line freight'),amount=money('total','extended line amount');
      if(unitCost<=0||amount<=0||freight!==0||!cents(r2(quantity*unitCost),sub)||!cents(sub,amount))fail('quantity, unit price, freight or extended product amount does not reconcile');
      const detail=take('description'),description=join(detail);if(!description||detail.some(i=>financial(i.s)||chargeClaim(i.s)))fail('the product description is missing, monetary or unsupported');detail.forEach(i=>used.add(i));used.add(anchor);
      const gstAmount=r2(amount*.1);out.push({...mk(strip(anchor.s)+' '+description,quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:orderMatch[1],documentMetadata:metadata});
    }
    const numericOrClaim=i=>financial(i.s)||/\d/.test(i.s)||chargeClaim(i.s);
    for(const i of all.filter(i=>String(i.csrProformaRegion||'').startsWith('body:')))if(!used.has(i)&&!grid(i.s)&&!i.csrProformaRule&&numericOrClaim(i))fail('an unassigned product or financial cell needs review');
    const summary=region('summary'),summaryRows=csrProformaRows(summary,3),labels=[/^Sub Total \(Excl\. GST\)[;:]?$/i,/^GST[;:]?$/i,/^Total Payable \(Incl\. GST\) AUD[;:]?$/i];
    const summaryHeads=[],totals=labels.map((re,n)=>{
      const candidates=summaryRows.filter(r=>re.test(join(r.t.filter(i=>i.x<535))));const row=one(candidates,['subtotal','GST','gross'][n]+' summary');summaryHeads.push(row);
      const values=row.t.filter(i=>i.x>=535&&!grid(i.s)&&!i.csrProformaRule);const valueText=join(values).replace(/[$\s]/g,'');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(valueText))fail('the printed summary amount is unreadable or duplicated');row.t.forEach(i=>used.add(i));return num(valueText);
    });
    if(!(summaryHeads[0].y>summaryHeads[1].y&&summaryHeads[1].y>summaryHeads[2].y&&Math.min(...numericCode.map(i=>i.y))>summaryHeads[0].y))fail('the product and summary bands overlap or changed order');
    const dueWords=region('amountdue'),dueRows=csrProformaRows(dueWords,3),dueLabel=one(dueRows.filter(r=>/^Total Amount Due$/i.test(join(r.t))),'amount due heading');
    const dueValues=dueRows.filter(r=>r.y<dueLabel.y-2&&/\d/.test(join(r.t))),dueValue=one(dueValues,'amount due value'),dueText=join(dueValue.t).replace(/[$\s]/g,'');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(dueText))fail('amount due is unreadable or duplicated');dueLabel.t.forEach(i=>used.add(i));dueValue.t.forEach(i=>used.add(i));
    const sum=key=>r2(out.reduce((s,i)=>s+i[key],0));if(!cents(sum('amount'),totals[0])||!cents(sum('gstAmount'),totals[1])||!cents(sum('grossAmount'),totals[2])||!cents(r2(totals[0]+totals[1]),totals[2])||!cents(totals[2],num(dueText)))fail('product charges, subtotal, GST, total payable or amount due do not reconcile');
    for(const row of rows){const remaining=row.t.filter(i=>!used.has(i)&&!grid(i.s)&&!i.csrProformaRule);if(remaining.some(i=>chargeClaim(i.s))&&remaining.some(i=>/\d/.test(i.s)))fail('an unassigned charge needs review');}
    for(const i of all)if(!used.has(i)&&financial(i.s))fail('an unassigned header, table, summary or payment amount needs review');
    log('Read CSR Gyprock proforma: '+out.length+' product line(s); $'+totals[0].toFixed(2)+' ex GST + $'+totals[1].toFixed(2)+' GST = $'+totals[2].toFixed(2)+'. Printed EA billing and pricing quantities agree; zero freight excluded.');
    return out;
  }

  function parseCsrGyprockInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^CSR Gyprock$/i.test(clean(i.s))||/^ABN\s+55\s*008\s*631\s*356$/i.test(clean(i.s))||/^www\.csr\.com\.au\/terms$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the CSR Gyprock invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),used=new Set();
    const financial=s=>/[$€£]\s*-?\s*\d|\b\d[\d,]*\.\d+\b/.test(clean(s));
    const descriptionMoney=s=>/[$€£¥]/.test(s)||/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price)(?=\b|\d)/i.test(s)||financial(clean(s).replace(/\b\d+(?:\.\d+)?\s*(?:bmt|mm|cm|m)\b/gi,''));
    const money=(item,label)=>{const s=clean(item.s).replace(/[$\s]/g,'');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const n=num(s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(item);return n;};
    const beside=(head,re,label)=>one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+2&&i.x<head.x+220&&re.test(clean(i.s))),label);
    const calendar=(s,label)=>{const m=clean(s).match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/),months=['January','February','March','April','May','June','July','August','September','October','November','December'];if(!m)fail(label+' is invalid');const month=months.findIndex(v=>v.toLowerCase()===m[2].toLowerCase()),d=new Date(Date.UTC(Number(m[3]),month,Number(m[1])));if(month<0||d.getUTCFullYear()!==Number(m[3])||d.getUTCMonth()!==month||d.getUTCDate()!==Number(m[1]))fail(label+' is not a calendar date');return m[3]+'-'+String(month+1).padStart(2,'0')+'-'+m[1].padStart(2,'0');};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page invoice is supported');
    if(clean(find(/^Page \d+ of \d+$/i,'page count').s)!=='Page 1 of 1')fail('the declared invoice page is incomplete');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs manual review');
    find(/^CSR Gyprock$/i,'supplier name');find(/^Tax Invoice$/i,'tax invoice title');const abn=find(/^ABN\b/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='55008631356')fail('supplier ABN changed');find(/^www\.csr\.com\.au\/terms$/i,'supplier terms website');
    const invoiceHead=find(/^Invoice No:$/i,'invoice number heading'),invoiceValue=beside(invoiceHead,/^\d+$/,'invoice number'),dateHead=find(/^Date:$/i,'invoice date heading'),dateValue=beside(dateHead,/^\d{1,2} [A-Za-z]+ \d{4}$/,'invoice date');
    if(invoiceHead.y<=dateHead.y)fail('invoice header order changed');used.add(invoiceValue);const invoice=clean(invoiceValue.s),date=calendar(dateValue.s,'invoice date');
    const dueHead=find(/^Due Date$/i,'due date heading'),dueValue=one(all.filter(i=>i.y<dueHead.y-3&&i.y>dueHead.y-30&&i.x>dueHead.x-130&&i.x<dueHead.x+dueHead.w+50&&/^\d{1,2} [A-Za-z]+ \d{4}$/.test(clean(i.s))),'due date'),dueDate=calendar(dueValue.s,'due date');if(dueDate<date)fail('the due date precedes the invoice date');
    const amountDueHead=find(/^Total Amount Due$/i,'amount due heading'),amountDue=money(one(all.filter(i=>i.y<amountDueHead.y-3&&i.y>amountDueHead.y-30&&i.x>amountDueHead.x-5&&/^\$/.test(clean(i.s))),'amount due'),'amount due');
    const productHead=find(/^Product$/i,'product heading'),codeHead=find(/^Code$/i,'product code heading'),descHead=find(/^Product Description$/i,'description heading'),billingHead=find(/^Billing$/i,'billing heading'),pricingHead=find(/^Pricing$/i,'pricing heading'),priceHead=find(/^Unit price$/i,'unit price heading'),subHead=find(/^Sub-Total$/i,'line subtotal heading'),freightHead=find(/^Freight$/i,'freight heading'),totalHead=find(/^Total$/i,'line total heading'),exHead=find(/^\(Excl\.GST\)$/i,'line ex GST heading');
    const quantityHeads=all.filter(i=>/^Quantity$/i.test(clean(i.s)));if(quantityHeads.length!==2)fail('the separate billing and pricing quantity headings are missing or duplicated');
    const billingQtyHead=one(quantityHeads.filter(i=>Math.abs(i.x+i.w/2-billingHead.x-billingHead.w/2)<8),'billing quantity heading'),pricingQtyHead=one(quantityHeads.filter(i=>Math.abs(i.x+i.w/2-pricingHead.x-pricingHead.w/2)<8),'pricing quantity heading');
    if(!(productHead.x<descHead.x&&descHead.x<billingHead.x&&billingHead.x<pricingHead.x&&pricingHead.x<priceHead.x&&priceHead.x<subHead.x&&subHead.x<freightHead.x&&freightHead.x<totalHead.x)||Math.abs(productHead.y-billingHead.y)>2||Math.abs(productHead.y-pricingHead.y)>2||Math.abs(codeHead.y-billingQtyHead.y)>2||Math.abs(codeHead.y-pricingQtyHead.y)>2||Math.abs(codeHead.y-exHead.y)>2||Math.abs(descHead.y-priceHead.y)>2||Math.abs(descHead.y-subHead.y)>2||Math.abs(descHead.y-freightHead.y)>2)fail('product column headings changed');
    const summaryHeads=[find(/^Sub Total \(Excl\. GST\)$/i,'invoice subtotal heading'),find(/^GST$/i,'invoice GST heading'),find(/^Total Payable \(Incl\. GST\) AUD$/i,'invoice gross heading')],paymentHead=find(/^Payment Options$/i,'payment section heading');
    if(!(codeHead.y>summaryHeads[0].y&&summaryHeads[0].y>summaryHeads[1].y&&summaryHeads[1].y>summaryHeads[2].y&&summaryHeads[2].y>paymentHead.y))fail('product, totals or payment sections changed');
    const areaHeads=all.filter(i=>/^Total M2$/i.test(clean(i.s))),feeHeads=all.filter(i=>/^Supply Chain Impact Charge$/i.test(clean(i.s))),areaPriced=areaHeads.length>0||feeHeads.length>0;
    let areaHead,feeHead,areaItems=[],areaValue,tableBottom=summaryHeads[0].y+3;
    if(areaPriced){
      areaHead=one(areaHeads,'area summary heading');feeHead=one(feeHeads,'supply chain charge heading');
      if(!(codeHead.y>areaHead.y&&areaHead.y>feeHead.y&&feeHead.y>summaryHeads[0].y))fail('product, charge or area sections changed');
      areaItems=all.filter(i=>i.x>pricingQtyHead.x-3&&i.x<priceHead.x-4&&i.y<areaHead.y+10&&i.y>areaHead.y-10);areaValue=one(areaItems.filter(i=>/^\d+\.\d{3}$/.test(clean(i.s))),'printed total pricing area');const areaUnit=one(areaItems.filter(i=>/^M2$/i.test(clean(i.s))),'total area unit');if(areaItems.length!==2)fail('the total pricing area is ambiguous');[areaHead,areaValue,areaUnit].forEach(i=>used.add(i));
      tableBottom=Math.max(...areaItems.map(i=>i.y),areaHead.y)+3;
    }
    const tableTop=Math.min(codeHead.y,billingQtyHead.y,pricingQtyHead.y,exHead.y)-3,body=all.filter(i=>i.y<tableTop&&i.y>tableBottom),anchors=body.filter(i=>i.x>=codeHead.x-4&&i.x<descHead.x-4&&/^\d+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[];
    if(!anchors.length)fail('no complete billed product rows found');
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],upper=n===0?tableTop:anchor.y+6,lower=n+1<anchors.length?anchors[n+1].y+6:tableBottom,block=body.filter(i=>i.y<upper&&i.y>lower),line=block.filter(i=>Math.abs(i.y-anchor.y)<2);used.add(anchor);
      const field=(left,right,label)=>{const item=one(line.filter(i=>i.x>=left&&i.x<right),label);used.add(item);return item;};
      const billed=field(billingQtyHead.x-4,pricingQtyHead.x-4,'billing quantity and unit'),priced=field(pricingQtyHead.x-4,priceHead.x-4,'pricing quantity and unit'),b=clean(billed.s).match(/^(\d+(?:\.\d+)?)\s+(SHT|EA)$/),p=clean(priced.s).match(/^(\d+(?:\.\d{1,3})?)\s+(M2|EA)$/);
      if(!b||!p||Number(b[1])<=0||!Number.isInteger(Number(b[1]))||Number(b[1])>1e6||Number(p[1])<=0||Number(p[1])>1e6|| (areaPriced?b[2]!=='SHT'||p[2]!=='M2':b[2]!=='EA'||p[2]!=='EA'||Number(b[1])!==Number(p[1])))fail('the explicit billing and pricing quantities or units are invalid');
      const quantity=Number(p[1]),unitCost=money(field(priceHead.x-4,subHead.x-4,'unit price'),'unit price'),sub=money(field(subHead.x-4,freightHead.x-4,'product subtotal'),'product subtotal'),freight=money(field(freightHead.x-4,totalHead.x-20,'product freight'),'product freight'),net=money(field(totalHead.x-20,Infinity,'extended product amount'),'extended product amount');
      if(unitCost<=0||net<=0||freight!==0||!cents(r2(quantity*unitCost),sub)||!cents(sub,net))fail('pricing quantity, unit price, freight or extended amount does not reconcile');
      const detail=block.filter(i=>i.x>=descHead.x-4&&i.x<billingQtyHead.x-6).sort((a,b)=>b.y-a.y||a.x-b.x);if(!detail.length||!detail.some(i=>Math.abs(i.y-anchor.y)<6)||detail.some((i,n)=>descriptionMoney(i.s)||/\b(?:additional charges?|surcharge|freight|discount|subtotal)\b/i.test(i.s)||detail.slice(0,n).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5)))fail('product detail is missing, monetary or unsupported');detail.forEach(i=>used.add(i));
      const gstAmount=r2(net*.1),description=clean(anchor.s)+' '+clean(detail.map(i=>i.s).join(' '))+' (Billing: '+clean(billed.s)+'; pricing: '+clean(priced.s)+')';
      out.push({...mk(description,quantity,unitCost,areaPriced?'M2':'EA'),amount:net,gstAmount,grossAmount:r2(net+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:invoice});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned product or financial cell needs review');
    if(areaPriced){
      if(Math.abs(out.reduce((s,i)=>s+i.quantity,0)-num(areaValue.s))>.000001)fail('product pricing quantities do not match the printed total M2');
      const feeAmount=money(one(all.filter(i=>Math.abs(i.y-feeHead.y)<2&&i.x>feeHead.x+feeHead.w+5&&i.x>freightHead.x),'supply chain charge amount'),'supply chain charge');if(feeAmount<=0)fail('the supply chain charge must be a positive printed amount');used.add(feeHead);
      const feeTax=r2(feeAmount*.1);out.push({...mk(clean(feeHead.s),1,feeAmount,'EA'),amount:feeAmount,gstAmount:feeTax,grossAmount:r2(feeAmount+feeTax),tax:'GST Applied',gstCalculated:true,supplierRef:invoice});
    }
    const totals=summaryHeads.map((head,n)=>{used.add(head);return money(one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+4),['subtotal','GST','gross'][n]+' value'),['subtotal','GST','gross'][n]);}),[net,gst,gross]=totals,sum=key=>r2(out.reduce((s,i)=>s+i[key],0));
    if(!cents(sum('amount'),net)||!cents(sum('gstAmount'),gst)||!cents(sum('grossAmount'),gross)||!cents(r2(net+gst),gross)||!cents(gross,amountDue))fail('product and flat charge totals do not reconcile to printed subtotal, GST, total and amount due');
    const tableEnd=summaryHeads[2].y-3;
    if(all.some(i=>i.y<tableTop&&i.y>tableEnd&&!used.has(i)))fail('an unassigned product, area, charge or summary token needs review');
    if(all.some(i=>!used.has(i)&&financial(i.s)))fail('an unassigned invoice, payment or footer amount needs review');
    const documentMetadata={supplier:'CSR Gyprock',supplierAbn:'55008631356',invoiceNumber:invoice,date,dueDate,documentType:'Tax Invoice'};out.forEach(i=>i.documentMetadata=documentMetadata);
    log('Read CSR Gyprock: '+out.length+' charge(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. '+(areaPriced?'Printed M2 pricing quantity retained; sheet count is descriptive context. Flat supply chain charge counted once.':'Printed EA billing and pricing quantities agree. Each-priced products retained; no area or supply chain charge inferred.'));
    return out;
  }

  function parseDuluxInvoice(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Dulux Australia$/i.test(clean(i.s))||/^Dulux Australia is a division of DuluxGroup \(Australia\) Pty Ltd, ABN\b/i.test(clean(i.s))||/^https:\/\/www\.duluxgroup\.com\.au\/conditions-of-sale\/$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Dulux invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),used=new Set();
    const rows=items=>{const out=[];for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=out.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else out.push({y:i.y,t:[i]});}out.forEach(r=>r.t.sort((a,b)=>a.x-b.x));return out;};
    const printedMoney=(item,label,signed=false)=>{const s=clean(item.s).replace(/[$\s]/g,'');if(!/^-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a printed cent amount');const n=num(s);if(!Number.isFinite(n)||Math.abs(n)>1e8||!signed&&n<0)fail(label+' has an unsupported sign or value');used.add(item);return n;};
    const financial=s=>/[$€£]\s*-?\s*\d|-\s*\$\s*\d|\b\d[\d,]*\.\d+\b/.test(clean(s));
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page invoice is supported');
    if(clean(find(/^Page \d+ of \d+$/i,'page count').s)!=='Page 1 of 1')fail('the declared invoice page is incomplete');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('the printed currency needs review');
    find(/^Dulux Australia$/i,'supplier name');find(/^Tax Invoice$/i,'tax invoice title');
    const legal=find(/^Dulux Australia is a division of DuluxGroup \(Australia\) Pty Ltd, ABN\b/i,'supplier legal identity');
    if(clean(legal.s).replace(/^.*\bABN\s*/i,'').replace(/\D/g,'')!=='67000049427')fail('supplier ABN changed');
    find(/^https:\/\/www\.duluxgroup\.com\.au\/conditions-of-sale\/$/i,'supplier website');
    const invoiceHead=find(/^Tax Invoice No:/i,'invoice number heading'),invoiceMatch=clean(invoiceHead.s).match(/^Tax Invoice No:\s*(\d+)\s+Sales Order No:\s*(\d+)$/i);
    if(!invoiceMatch)fail('invoice or sales order number is incomplete');
    const dateHead=find(/^Invoice Date:/i,'invoice date heading'),dateMatch=clean(dateHead.s).match(/^Invoice Date:\s*(\d{2})\/(\d{2})\/(\d{4})\s+([01]\d|2[0-3]):([0-5]\d)\s+Served By:\s*\S.*$/i);
    if(!dateMatch||Math.abs(dateHead.y-invoiceHead.y)>2||dateHead.x<invoiceHead.x+invoiceHead.w)fail('invoice date, time or header position is invalid');
    const date=dateMatch[3]+'-'+dateMatch[2]+'-'+dateMatch[1],calendar=new Date(date+'T12:00:00Z');if(!Number.isFinite(calendar.getTime())||calendar.toISOString().slice(0,10)!==date)fail('invoice date is not a calendar date');
    const h={docket:find(/^Del Dkt$/i,'delivery docket column'),product:find(/^Product$/i,'product column'),description:find(/^Description$/i,'description column'),quantity:find(/^Quantity$/i,'quantity column'),unit:find(/^Units$/i,'units column'),net:find(/^Net Value$/i,'net value column'),gross:find(/^Total Amount$/i,'total amount column')};
    const rates=all.filter(i=>/^Unit Price$/i.test(clean(i.s))).sort((a,b)=>a.x-b.x);if(rates.length!==2)fail('the ex- and inclusive-price headings are missing or duplicated');[h.price,h.priceInc]=rates;
    const top=[h.docket,h.product,h.description,h.price,h.net,h.priceInc,h.gross];if(top.some(i=>Math.abs(i.y-h.docket.y)>2)||Math.abs(h.quantity.y-h.unit.y)>2||h.docket.y-h.quantity.y<5||h.docket.y-h.quantity.y>20||invoiceHead.y<=h.docket.y)fail('product heading rows changed');
    const sub=(head,re,label)=>one(all.filter(i=>Math.abs(i.y-h.quantity.y)<2&&Math.abs(i.x+i.w-head.x-head.w)<2&&re.test(clean(i.s))),label);
    // The brand and colour headings align at their left edges, unlike prices.
    const colourBrand=one(all.filter(i=>/^Colour Brand$/i.test(clean(i.s))&&Math.abs(i.y-h.quantity.y)<2&&Math.abs(i.x-h.product.x)<2),'colour brand heading'),colourSerial=one(all.filter(i=>/^Colour\/Serial$/i.test(clean(i.s))&&Math.abs(i.y-h.quantity.y)<2&&Math.abs(i.x-h.description.x)<2),'colour/serial heading');
    for(const [head,re,label]of[[h.price,/^Ex GST$/i,'unit ex GST'],[h.net,/^Ex GST$/i,'net ex GST'],[h.priceInc,/^Inc GST$/i,'unit inclusive GST'],[h.gross,/^Inc GST$/i,'line inclusive GST']])sub(head,re,label);
    const columns=[h.docket,h.product,h.description,h.quantity,h.unit,h.price,h.net,h.priceInc,h.gross];if(columns.some((v,n,a)=>n&&v.x<=a[n-1].x))fail('product column order changed');
    const dispatch=find(/^Despatched on \d{1,2} [A-Za-z]{3} \d{4}$/i,'despatch section'),summaryLabels=['Total Amount Payable Ex GST:','Total GST:','Total Amount Payable Inc GST:','Total Amount Paid:','Balance Due:'],summary=summaryLabels.map(label=>one(all.filter(i=>clean(i.s).toLowerCase()===label.toLowerCase()),label+' heading'));
    if(summary.some((v,n,a)=>n&&v.y>=a[n-1].y)||Math.abs(dispatch.y-summary[0].y)>2||h.quantity.y<=dispatch.y+10)fail('product, despatch or invoice total bands changed');
    const totals=summary.map((head,n)=>{const row=all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+3);return printedMoney(one(row,summaryLabels[n]+' value'),summaryLabels[n],n===3);});
    const [netTotal,gstTotal,grossTotal,paidSigned,balance]=totals;if(netTotal<=0||gstTotal<=0||grossTotal<=0||paidSigned>0||!cents(r2(netTotal+gstTotal),grossTotal)||!cents(r2(grossTotal+paidSigned),balance)||balance>grossTotal)fail('printed invoice totals, paid amount and balance do not reconcile');
    const body=all.filter(i=>i.y<h.quantity.y-3&&i.y>dispatch.y+3),anchors=body.filter(i=>i.x>=h.docket.x-3&&i.x<h.product.x-3&&/^\d+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[];
    if(!anchors.length)fail('no complete billed product rows found');
    const boundaries=[h.quantity.x-4,h.unit.x-4,h.price.x-4,h.net.x-4,h.priceInc.x-4,h.gross.x-4,Infinity];
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],lower=n+1<anchors.length?anchors[n+1].y+2:dispatch.y+3,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower),line=block.filter(i=>Math.abs(i.y-anchor.y)<2);used.add(anchor);
      const cell=(col,label)=>{const value=one(line.filter(i=>i.x>=boundaries[col]&&i.x<boundaries[col+1]),label);used.add(value);return value;};
      const code=one(line.filter(i=>i.x>=h.product.x-3&&i.x<h.description.x-3),'product code');if(!/^(?=.*\d)[A-Z0-9][A-Z0-9._/\-]*$/i.test(clean(code.s)))fail('a product code is invalid');used.add(code);
      const q=cell(0,'billed quantity'),unit=cell(1,'billing unit');if(!/^\d+\.\d{3}$/.test(clean(q.s))||clean(unit.s)!=='EA')fail('the printed quantity or billing unit is invalid');
      const quantity=num(q.s),unitCost=printedMoney(cell(2,'unit ex GST price'),'unit ex GST price'),net=printedMoney(cell(3,'net line value'),'net line value'),unitInc=printedMoney(cell(4,'unit inclusive price'),'unit inclusive price'),gross=printedMoney(cell(5,'inclusive line amount'),'inclusive line amount'),inc3=Math.round((unitCost*1.1+Number.EPSILON)*1000)/1000,gstAmount=r2(gross-net);
      if(!(quantity>0&&quantity<=1e6&&unitCost>0&&net>0&&gross>net)||!cents(r2(quantity*unitCost),net)||!cents(r2(inc3),unitInc)||!cents(r2(quantity*inc3),gross)||!cents(r2(net*.1),gstAmount))fail('quantity, ex GST price, line net, inclusive price or GST do not reconcile');
      const detail=block.filter(i=>i.x>=h.description.x-3&&i.x<h.quantity.x-8),primary=detail.filter(i=>Math.abs(i.y-anchor.y)<2),colour=detail.filter(i=>i.y<anchor.y-2),brands=block.filter(i=>i.x>=h.product.x-3&&i.x<h.description.x-3&&i.y<anchor.y-2);
      if(!primary.length||!colour.length||!brands.length||[...detail,...brands].some(i=>financial(i.s)||/\b(?:additional charges?|surcharge|freight|discount|subtotal)\b/i.test(i.s)))fail('product, brand or colour detail is missing, monetary or unsupported');
      [...detail,...brands].forEach(i=>used.add(i));const join=items=>rows(items).map(r=>clean(r.t.map(i=>i.s).join(' '))).join(' '),description=clean(code.s)+' '+join(primary)+' (Brand: '+join(brands)+'; Colour: '+join(colour)+')';
      out.push({...mk(description,quantity,unitCost,'EA'),amount:net,gstAmount,grossAmount:gross,tax:'GST Applied',supplierRef:invoiceMatch[1],documentMetadata:{supplier:'Dulux Australia',supplierLegalName:'DuluxGroup (Australia) Pty Ltd',supplierAbn:'67000049427',invoiceNumber:invoiceMatch[1],date,documentType:'Tax Invoice',salesOrderNumber:invoiceMatch[2]}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned product or financial token needs review');
    const sum=k=>r2(out.reduce((s,i)=>s+i[k],0));if(!cents(sum('amount'),netTotal)||!cents(sum('gstAmount'),gstTotal)||!cents(sum('grossAmount'),grossTotal))fail('product charges do not reconcile to printed invoice totals');
    const paymentHead=find(/^Payment Information:$/i,'payment information heading'),paymentAmount=find(/^Amount$/i,'payment amount heading'),paidHead=find(/^Total Amount Paid$/i,'payment panel total');find(/^Paid In Store$/i,'payment status');
    if(Math.abs(paymentHead.y-paymentAmount.y)>2||paymentHead.x>=paymentAmount.x||paymentHead.y<=paidHead.y||paidHead.y<=invoiceHead.y)fail('the payment panel layout changed');
    const panelTotal=printedMoney(one(all.filter(i=>Math.abs(i.y-paidHead.y)<2&&i.x>paymentAmount.x-10),'payment panel total amount'),'payment panel total amount');
    const paymentBody=all.filter(i=>i.x>=paymentHead.x-3&&i.y<paymentHead.y-2&&i.y>paidHead.y+2),allocRows=rows(paymentBody.filter(i=>!/^_+$/.test(clean(i.s))));let allocated=0;
    if(!allocRows.length)fail('payment allocations are missing');for(const row of allocRows){const label=one(row.t.filter(i=>i.x<paymentAmount.x-10),'payment method'),amount=one(row.t.filter(i=>i.x>=paymentAmount.x-10),'payment allocation');if(!/^(?:Credit Card|Debit Card|Cash|EFTPOS|EFT|Bank Transfer|Cheque|Gift Card|Voucher)$/i.test(clean(label.s)))fail('an unsupported payment allocation needs review');allocated=r2(allocated+printedMoney(amount,'payment allocation'));}
    if(!cents(allocated,panelTotal)||!cents(panelTotal,-paidSigned))fail('payment allocations do not match the printed paid totals');
    const roundingA=find(/^Total Amt Inc GST has been determined using Unit Price Inc GST calculated to three decimal places \(Unit Price Inc GST is shown rounded to the nearest cent\)\.$/i,'inclusive price rounding statement'),roundingB=find(/^Total GST is determined using GST for each line calculated to two decimal places\. All rounding has been performed in accordance with normal commercial practice\.$/i,'line GST rounding statement');
    if(!(summary[4].y>roundingA.y&&roundingA.y>roundingB.y&&roundingB.y>legal.y))fail('rounding and supplier footer positions changed');
    if(all.some(i=>!used.has(i)&&(financial(i.s)||i.y<invoiceHead.y-2&&isNum(i.s))))fail('an unassigned invoice, payment or footer amount needs review');
    log('Read Dulux: '+out.length+' product line(s); $'+netTotal.toFixed(2)+' ex GST + $'+gstTotal.toFixed(2)+' GST = $'+grossTotal.toFixed(2)+'. Printed brand and colour retained. Paid amounts and balance are payment details, not additional charges.');
    return out;
  }

  function parseWebforgeLocker(all) {
    if(!all.some(i=>/^Webforge Locker Australia$/i.test(i.s.trim())))return null;
    const fail=why=>{throw Error('Could not read the Webforge Locker invoice: '+why+'. Review the PDF before adding lines.');};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=(items,re)=>one(items.filter(i=>re.test(clean(i.s))),'a required heading');
    const money=(s,label)=>{const v=num(s);if(!Number.isFinite(v)||v<0||v>1e8||Math.abs(v*100-Math.round(v*100))>1e-6)fail(label+' has invalid precision or value');return v;};
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    const count=one(all.filter(i=>i.page===1&&/^Page 1 of \d+$/i.test(clean(i.s))),'the first page count'),declared=Number(clean(count.s).match(/^Page 1 of (\d+)$/i)[1]);
    if(![1,2].includes(declared))fail('only a complete one- or two-page invoice is supported');
    if(pages.length!==declared||pages.some((page,n)=>page!==n+1))fail(declared===2?'both pages of this invoice layout are required':'the declared single-page invoice is incomplete');
    let identity=null;const perPage=[];
    for(const page of pages){
      const items=all.filter(i=>i.page===page);
      find(items,/^Webforge Locker Australia$/i);find(items,new RegExp('^Page '+page+' of '+declared+'$'));
      const abn=find(items,/^ABN\s+\d/i);if(abn.s.replace(/\D/g,'')!=='99004353922')fail('supplier ABN changed');
      for(const extra of items.filter(i=>/\bABN\b/i.test(i.s)))if(extra.s.replace(/\D/g,'')!=='99004353922')fail('supplier ABN is inconsistent');
      const title=find(items,/^Tax Invoice:\s*\d{4}\/IV\d+$/i),invoice=clean(title.s).replace(/^Tax Invoice:\s*/i,'');
      // PDF.js may split ISO dates into five fragments, or merge the label
      // and value. Read one complete labelled header row, not one text item.
      // The narrow left header band excludes customer notes and footer dates.
      const dateRows=[];
      for(const fragment of items.filter(i=>i.x>=title.x-3&&i.x<title.x+200&&i.y<title.y-5&&i.y>title.y-50).sort((a,b)=>b.y-a.y||a.x-b.x)){
        const row=dateRows.find(r=>Math.abs(r.y-fragment.y)<3);
        if(row)row.items.push(fragment);else dateRows.push({y:fragment.y,items:[fragment]});
      }
      const labelled=dateRows.map(row=>({...row,text:clean(row.items.sort((a,b)=>a.x-b.x).map(i=>i.s).join(' '))})).filter(row=>/^Invoice\s*Date\s*:/i.test(row.text));
      const dateHead=one(labelled,'the invoice date header');
      const dateMatch=dateHead.text.match(/^Invoice\s*Date\s*:\s*(\d{4})\s*-\s*(\d{2})\s*-\s*(\d{2})$/i);
      if(!dateMatch)fail('the invoice date is incomplete or ambiguous');
      const date=dateMatch[1]+'-'+dateMatch[2]+'-'+dateMatch[3];
      const calendar=new Date(date+'T12:00:00Z');
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(calendar.getTime())||calendar.toISOString().slice(0,10)!==date)fail('invoice date is invalid');
      const remit=find(items,/^Please remit by direct deposit \(Inv No .+\)$/i);
      if(clean(remit.s)!=='Please remit by direct deposit (Inv No '+invoice+')')fail('remittance invoice number differs from invoice heading');
      const pageRef=clean(find(items.filter(i=>i.y<50),/^AS\d+$/i).s);
      const current={invoice,date,reference:pageRef};
      if(identity&&Object.keys(current).some(k=>current[k]!==identity[k]))fail('invoice, date or reference differs between pages');
      identity=current;
      const notes=find(items,/^Notes:$/i),terms=find(items,/^All goods and services are supplied under the Webforge Locker Trading Terms and Conditions of Sale,$/i);
      if(notes.y<=terms.y+5)fail('notes/footer positions changed');
      const narrative=items.filter(i=>i.y<notes.y-2&&i.y>terms.y+3);
      if(narrative.some(i=>Math.abs(i.x-12.5)>4||isNum(i.s)||/[$€£]\s*\d|\b\d+[.,]\d{2}\b/.test(i.s)))fail('an unparsed amount or row appears in the notes section');
      if(page===2){
        // This continuation layout contains notes only. Refuse a new table or
        // any content outside its validated left-aligned narrative band.
        const country=find(items,/^Australia$/i),bodyTop=Math.min(dateHead.y-20,country.y-2);
        const body=items.filter(i=>i.y<bodyTop&&i.y>terms.y+3);
        if(body.some(i=>i!==notes&&!narrative.includes(i)))fail('the continuation page is not notes-only');
        if(items.some(i=>/^(?:Ln|Item Number|Description|Inv Qty|UM|Unit Price|Total Price|Sub Total|GST|Total AUD)$/i.test(clean(i.s))))fail('a continuation charge table needs review');
      }
      perPage.push({items,notes});
    }
    const first=perPage[0],items=first.items;
    const heading=find(items,/^Ln$/i),band=items.filter(i=>Math.abs(i.y-heading.y)<2);
    const col=re=>one(band.filter(i=>re.test(clean(i.s))),'a product column');
    const codeHead=col(/^Item Number$/i),desc=col(/^Description$/i),qty=col(/^Inv Qty$/i),unit=col(/^UM$/i),price=col(/^Unit Price$/i),amount=col(/^Total Price$/i);
    if(!(heading.x<codeHead.x&&codeHead.x<desc.x&&desc.x<qty.x&&qty.x<unit.x&&unit.x<price.x&&price.x<amount.x))fail('table column order changed');
    const subHead=find(items,/^Sub Total$/i),gstHead=find(items,/^GST$/i),totalHead=find(items,/^Total AUD$/i);
    if(!(heading.y>subHead.y&&subHead.y>gstHead.y&&gstHead.y>totalHead.y&&totalHead.y>first.notes.y))fail('table, totals or notes bands changed');
    const totalFor=h=>money(one(items.filter(i=>Math.abs(i.y-h.y)<2&&i.x>h.x+h.w+2&&isNum(i.s)),'a printed total').s,'a printed total');
    const subtotal=totalFor(subHead),gst=totalFor(gstHead),total=totalFor(totalHead);
    if(subtotal<=0||!cents(r2(subtotal*.1),gst)||!cents(r2(subtotal+gst),total))fail('printed subtotal, GST and total do not reconcile');
    const body=items.filter(i=>i.y<heading.y-2&&i.y>subHead.y+2);
    const indices=body.filter(i=>i.x>=heading.x-3&&i.x<codeHead.x-4&&/^\d+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y);
    if(!indices.length)fail('no item rows found');
    const out=[],assigned=new Set();
    for(let n=0;n<indices.length;n++){
      const index=indices[n];if(num(index.s)!==n+1)fail('item line numbers are missing or out of order');assigned.add(index);
      const lower=n+1<indices.length?indices[n+1].y+2:subHead.y+2;
      const row=body.filter(i=>i.y<index.y+2&&i.y>lower),anchor=row.filter(i=>Math.abs(i.y-index.y)<2);
      const code=one(anchor.filter(i=>i.x>=codeHead.x-4&&i.x<desc.x-3),'a product code');
      if(!/^[A-Za-z0-9][A-Za-z0-9._/\-]*$/.test(clean(code.s)))fail('a product code is invalid');if(isNum(code.s))assigned.add(code);
      const quantityItem=one(anchor.filter(i=>i.x>=qty.x-3&&i.x<unit.x-2&&isNum(i.s)),'a billed quantity');
      const priceItem=one(anchor.filter(i=>Math.abs(i.x+i.w-price.x-price.w)<2&&isNum(i.s)),'a unit price');
      const amountItem=one(anchor.filter(i=>Math.abs(i.x+i.w-amount.x-amount.w)<2&&isNum(i.s)),'an extended amount');
      [quantityItem,priceItem,amountItem].forEach(i=>assigned.add(i));
      const quantity=num(quantityItem.s),unitCost=money(priceItem.s,'a unit price'),net=money(amountItem.s,'an item amount');
      const measure=clean(one(anchor.filter(i=>i.x>=unit.x-2&&i.x<price.x-3),'a unit of measure').s);
      if(quantity<=0||quantity>1e6||net<=0||unitCost<=0||measure!=='EA'||!cents(r2(quantity*unitCost),net))fail('quantity, measure, unit price or amount does not reconcile');
      const detail=clean(row.filter(i=>i.x>=desc.x-3&&i.x<qty.x-8).sort((a,b)=>b.y-a.y||a.x-b.x).map(i=>i.s).join(' '));
      if(!detail)fail('an item description is missing');
      const gstAmount=r2(net*.1);
      out.push({...mk(clean(code.s)+' '+detail,quantity,unitCost,'EA'),amount:net,gstAmount,grossAmount:r2(net+gstAmount),tax:'GST Applied',supplierRef:identity.invoice});
    }
    if(body.some(i=>isNum(i.s)&&!assigned.has(i)))fail('an unparsed numeric item value needs review');
    const sum=k=>r2(out.reduce((s,i)=>s+i[k],0));
    if(!cents(sum('amount'),subtotal)||!cents(sum('gstAmount'),gst)||!cents(sum('grossAmount'),total))fail('item charges do not reconcile to all printed totals');
    const reference=find(items,/^Our Reference:$/i);
    const refValue=clean(one(items.filter(i=>Math.abs(i.y-reference.y)<2&&i.x>reference.x+reference.w+2&&i.x<450),'the order reference').s);
    if(refValue!==identity.reference)fail('order reference does not match the page footer');
    const documentMetadata={supplier:'Webforge Locker Australia',invoiceNumber:identity.invoice,date:identity.date};out.forEach(i=>i.documentMetadata=documentMetadata);
    log('Read Webforge Locker: '+out.length+' charge(s); $'+subtotal.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+(declared===2?'. Notes-only continuation excluded from charges.':'. Single-page invoice; contact and collection notes excluded from charges.'));
    return out;
  }


  function parseSydneyTools(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    const legal=/^SYDNEY TOOLS PTY LTD$/i,website=/^WWW\.SYDNEYTOOLS\.COM\.AU$/i,supplierAbn=/^ABN:\s*19\s*112\s*852\s*285$/i;
    if(!all.some(i=>legal.test(clean(i.s))||website.test(clean(i.s))||supplierAbn.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Sydney Tools invoice: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),used=new Set();
    const financial=s=>/[$€£¥]|\b\d[\d,]*\.\d+\b|(?:^|\s)\.\d+\b/.test(clean(s));
    const detailMoney=s=>/[$€£¥]/.test(s)||/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price|deposit|balance)(?=\b|\d)/i.test(s)&&/\d/.test(s)||financial(clean(s).replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m|Ah|mAh|V|W|kW|kg|Lt|litres?)\b/gi,''));
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('multi-page or incomplete invoices need review');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const names=all.filter(i=>legal.test(clean(i.s))),sites=all.filter(i=>website.test(clean(i.s)));
    if(!names.length&&!sites.length||names.length>1||sites.length>1)fail('supplier name or website is missing or duplicated');[...names,...sites].forEach(i=>used.add(i));
    const abn=find(/^ABN:/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='19112852285')fail('supplier ABN changed');used.add(abn);
    const invoiceHeading=find(/^(?:Cash Sale|Direct Debit Sale) Tax Invoice:/i,'invoice number heading'),invoiceMatch=clean(invoiceHeading.s).match(/^(Cash Sale|Direct Debit Sale) Tax Invoice:\s*(\d+)$/i);if(!invoiceMatch)fail('invoice number or sale heading is invalid');used.add(invoiceHeading);const invoice=invoiceMatch[2];
    const barcodes=all.filter(i=>/^\*.*\*$/.test(clean(i.s)));if(barcodes.length){const barcode=one(barcodes,'invoice barcode');if(clean(barcode.s)!=='*'+invoice+'*')fail('invoice barcode disagrees with the labelled invoice number');used.add(barcode);}
    const heading=find(/^Stock Details$/i,'stock table heading'),band=all.filter(i=>Math.abs(i.y-heading.y)<2),col=(re,label)=>one(band.filter(i=>re.test(clean(i.s))),label);
    const desc=col(/^Description$/i,'description column'),qty=col(/^Qty$/i,'quantity column'),warr=col(/^Warr$/i,'warranty column'),price=col(/^Unit Price$/i,'unit price column'),tax=col(/^Unit GST$/i,'unit GST column'),total=col(/^Total$/i,'line total column');
    if(!(heading.x<desc.x&&desc.x<qty.x&&qty.x<warr.x&&warr.x<price.x&&price.x<tax.x&&tax.x<total.x)||invoiceHeading.y<=heading.y)fail('product column order or header positions changed');[heading,desc,qty,warr,price,tax,total].forEach(i=>used.add(i));
    const end=find(/^Trade Terms:/i,'trade terms section'),subtotalHead=find(/^Sub Total:$/i,'subtotal heading'),gstHead=find(/^Total GST:$/i,'GST heading'),grossHead=find(/^Total Invoice:$/i,'invoice total heading');
    if(!(heading.y>end.y&&end.y>subtotalHead.y&&subtotalHead.y>gstHead.y&&gstHead.y>grossHead.y))fail('table or total positions changed');if(detailMoney(end.s))fail('trade terms contain an unsupported amount');used.add(end);
    const money=(item,label)=>{const text=clean(item.s).replace(/^\$\s*/,'');if(!/^(?:(?:\d{1,3}(?:,\d{3})+|\d+)?\.\d{2})$/.test(text))fail(label+' has invalid precision or value');const v=num(text);if(!Number.isFinite(v)||v<0||v>1e8)fail(label+' has invalid precision or value');used.add(item);return v;};
    const amountFor=(head,label)=>{used.add(head);return money(one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+2),label),label);};
    const subtotal=amountFor(subtotalHead,'printed subtotal'),gst=amountFor(gstHead,'printed GST'),gross=amountFor(grossHead,'printed invoice total');
    if(subtotal<=0||!cents(r2(subtotal+gst),gross))fail('subtotal, GST and total do not reconcile');
    const freight=find(/^Freight:$/i,'freight summary heading'),freightValues=all.filter(i=>Math.abs(i.y-freight.y)<2&&i.x>freight.x+freight.w+2);used.add(freight);
    if(freightValues.length&&(freightValues.length!==1||money(freightValues[0],'freight')!==0))fail('nonzero or unreadable freight needs review');
    const body=all.filter(i=>i.y<heading.y-2&&i.y>end.y+2),codes=body.filter(i=>i.x>=heading.x-2&&i.x<desc.x-3&&/^(?:\d+|\.F)$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y);
    if(!codes.length)fail('no product rows found');const out=[];let zeroFreight=0;
    for(let n=0;n<codes.length;n++){
      const code=codes[n],upper=code.y+2,lower=n+1<codes.length?codes[n+1].y+2:end.y+2;if(n&&Math.abs(code.y-codes[n-1].y)<2)fail('a stock row is duplicated');
      const row=body.filter(i=>i.y<upper&&i.y>lower),anchor=row.filter(i=>Math.abs(i.y-code.y)<2);used.add(code);
      const billed=one(anchor.filter(i=>/^\d+(?:\.\d+)?\s+(?:EACH|EA)$/i.test(clean(i.s))&&Math.abs(i.x+i.w-qty.x-qty.w)<2),'a billed quantity');used.add(billed);const quantity=Number(clean(billed.s).split(' ')[0]);if(quantity<=0||quantity>1e6||!Number.isInteger(quantity))fail('a billed quantity is invalid');
      const value=(head,label)=>money(one(anchor.filter(i=>Math.abs(i.x+i.w-head.x-head.w)<2),label),label),printedPrice=value(price,'unit price'),printedTax=value(tax,'unit GST'),grossAmount=value(total,'line amount');
      const detail=row.filter(i=>i.x>=desc.x-3&&i.x<qty.x-25).sort((a,b)=>b.y-a.y||a.x-b.x),primary=detail.filter(i=>Math.abs(i.y-code.y)<2);
      if(primary.length!==1||detail.some((i,k)=>detailMoney(i.s)||detail.slice(0,k).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5)))fail('product description is missing, duplicated or contains an unsupported amount');
      const gp=detail.filter(i=>/^GP No:/i.test(clean(i.s)));if(gp.some(i=>!/^GP No:\s*\d+$/i.test(clean(i.s)))||gp.length>1)fail('a product reference is unreadable or duplicated');detail.forEach(i=>used.add(i));
      const details=clean(detail.filter(i=>!gp.includes(i)).map(i=>i.s).join(' ')),warrantyItems=anchor.filter(i=>i.x>qty.x+qty.w+2&&i.x<price.x-3);
      if(warrantyItems.some(i=>detailMoney(i.s)))fail('a warranty field contains an unsupported amount');warrantyItems.forEach(i=>used.add(i));const warranty=clean(warrantyItems.map(i=>i.s).join(' '));
      if(/^\.F$/i.test(clean(code.s))){if(++zeroFreight>1||details!=='FREIGHT'||quantity!==1||warranty||printedPrice!==0||printedTax!==0||grossAmount!==0)fail('the freight row is not one complete zero-valued freight charge');continue;}
      if(printedPrice<=0||printedTax<=0||grossAmount<=0)fail('a charge lacks a positive price or printed GST evidence');
      // Displayed unit amounts are rounded. Preserve the authoritative printed
      // inclusive extension by deriving its reconciled ex-GST sales-unit rate.
      const amount=r2(grossAmount/1.1),gstAmount=r2(grossAmount-amount),unitCost=+(amount/quantity).toFixed(10);
      if(!cents(r2(quantity*unitCost),amount)||!cents(r2(amount*.1),gstAmount)||Math.abs(unitCost-printedPrice)>.00500001||Math.abs(gstAmount/quantity-printedTax)>.00500001)fail('displayed unit price or unit GST is inconsistent with the extended line total');
      const description=clean(code.s)+' '+details+(warranty?' (Warranty: '+warranty+')':'')+' (printed unit ex GST $'+printedPrice.toFixed(2)+'; unit GST $'+printedTax.toFixed(2)+'; line incl GST $'+grossAmount.toFixed(2)+')';
      out.push({...mk(description,quantity,unitCost,'EA'),amount,gstAmount,grossAmount,tax:'GST Applied',supplierRef:invoice,check:'check'});
    }
    if(body.some(i=>!used.has(i)))fail('a table amount or product token has no matched product row');
    const sum=k=>r2(out.reduce((s,i)=>s+i[k],0));if(!out.length||!cents(sum('amount'),subtotal)||!cents(sum('gstAmount'),gst)||!cents(sum('grossAmount'),gross))fail('product charges do not reconcile to all printed totals');
    const dateLabel=find(/^Date$/i,'invoice date heading'),dateValue=one(all.filter(i=>i.y<dateLabel.y-2&&i.y>dateLabel.y-16&&i.x>dateLabel.x-25),'the invoice date'),date=clean(dateValue.s);[dateLabel,dateValue].forEach(i=>used.add(i));
    const m=date.match(/^(\d{1,2})\s+([A-Z]{3})\s+(\d{4})$/i),months=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];if(!m||!months.includes(m[2].toUpperCase()))fail('invoice date is invalid');
    const iso=m[3]+'-'+String(months.indexOf(m[2].toUpperCase())+1).padStart(2,'0')+'-'+m[1].padStart(2,'0'),calendar=new Date(iso+'T12:00:00Z');if(!Number.isFinite(calendar.getTime())||calendar.toISOString().slice(0,10)!==iso)fail('invoice date is not a calendar date');
    if(all.some(i=>!used.has(i)&&detailMoney(i.s)))fail('an unassigned header, footer or summary amount needs review');
    const documentMetadata={supplier:'Sydney Tools Pty Ltd',supplierAbn:'19112852285',invoiceNumber:invoice,date:iso,documentType:'Tax Invoice'};out.forEach(i=>i.documentMetadata=documentMetadata);
    log('Read Sydney Tools: '+out.length+' charges; $'+subtotal.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. Rates derived from printed inclusive line totals; displayed unit prices and GST retained in descriptions. '+(zeroFreight?'Verified zero-valued freight excluded. ':'')+'Review yellow lines.');return out;
  }


  function parseBydAspleyService(all) {
    if(!all.some(i=>/Zupps Aspley PTY LTD t\/as BYD Aspley/i.test(i.s)))return null;
    const fail=why=>{throw Error('Could not read the BYD Aspley service invoice: '+why+'. Review the PDF before adding lines.');};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const one=(values,label)=>{if(values.length!==1)fail(label+' is missing or duplicated');return values[0];};
    const find=(items,re)=>one(items.filter(i=>re.test(clean(i.s))),'a required heading');
    const moneyValue=s=>{const v=num(s);if(!Number.isFinite(v)||Math.abs(v)>1e8||Math.abs(v*100-Math.round(v*100))>1e-6)fail('an amount is invalid');return v;};
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    if(pages.length!==2||pages[0]!==1||pages[1]!==2)fail('expected both pages of the service invoice');
    let identity=null;const pageItems=[];
    for(const page of pages){
      const items=all.filter(i=>i.page===page);
      find(items,/^Service TAX Invoice$/i);find(items,new RegExp('^Page '+page+' of 2$'));
      const abn=find(items,/^ABN\s*:/i);if(abn.s.replace(/\D/g,'')!=='65009900298')fail('the supplier ABN changed');
      const doc=find(items,/^Doc #:\s*$/i);
      const invoice=clean(one(items.filter(i=>Math.abs(i.y-doc.y)<2&&i.x>doc.x+doc.w+2),'the invoice number').s);
      if(!/^[A-Za-z0-9-]{3,40}$/.test(invoice))fail('the invoice number is invalid');
      const below=(label,right)=>{
        const h=find(items,label);return clean(one(items.filter(i=>i.y<h.y-2&&i.y>h.y-16&&i.x>=h.x-2&&i.x<right),'a vehicle identity field').s);
      };
      const reg=below(/^Reg\. No\.$/i,80),vin=below(/^Vehicle ID\.$/i,190),date=below(/^Doc\. Date$/i,80);
      if(!/^[A-Za-z0-9 -]{3,15}$/.test(reg)||!/^\w{17}$/.test(vin)||!/^\d{2}\/\d{2}\/\d{2}$/.test(date))fail('vehicle or date fields are invalid');
      const [day,month,year]=date.split('/'),iso='20'+year+'-'+month+'-'+day;
      const calendar=new Date(iso+'T12:00:00Z');
      if(!Number.isFinite(calendar.getTime())||calendar.toISOString().slice(0,10)!==iso)fail('document date is not a valid calendar date');
      const current={invoice,reg,vin,date};
      if(identity&&Object.keys(current).some(k=>current[k]!==identity[k]))fail('invoice, vehicle or date differs between pages');
      identity=current;
      const desc=find(items,/^Description$/i),operation=find(items,/^Operation$/i),amount=find(items,/^Amount$/i),labour=find(items,/^Labour$/i);
      if([operation,amount,labour].some(i=>Math.abs(i.y-desc.y)>2)||!(labour.x<operation.x&&operation.x<desc.x&&desc.x<amount.x))fail('service table columns changed');
      pageItems.push({items,desc,operation,amount});
    }
    const first=pageItems[0],last=pageItems[1],sameRow=(items,h)=>items.filter(i=>Math.abs(i.y-h.y)<2);
    const totalValue=(items,re)=>{const h=find(items,re);return moneyValue(one(sameRow(items,h).filter(i=>i.x>h.x+h.w+4&&isNum(i.s)),'a printed total').s);};
    const labourTotalHead=find(first.items,/^Total - Labour$/i),partsTotalHead=find(last.items,/^Total - Parts$/i);
    const labourTotal=totalValue(first.items,/^Total - Labour$/i),partsTotal=totalValue(last.items,/^Total - Parts$/i);
    const jobs=first.items.filter(i=>/^Job#$/i.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[];
    if(!jobs.length||first.desc.y<=jobs[0].y||jobs[jobs.length-1].y<=labourTotalHead.y)fail('labour job positions changed');
    let printedLabour=0;
    for(let n=0;n<jobs.length;n++){
      const h=jobs[n],row=sameRow(first.items,h),bottom=n+1<jobs.length?jobs[n+1].y:labourTotalHead.y;
      const index=num(one(row.filter(i=>i.x>h.x+h.w&&i.x<first.operation.x-3&&isNum(i.s)),'a job index').s);
      if(index!==n+1)fail('job indices are missing or out of order');
      const code=clean(one(row.filter(i=>i.x>=first.operation.x-2&&i.x<first.desc.x-2),'an operation code').s);
      const title=clean(one(first.items.filter(i=>Math.abs(i.x-first.desc.x)<3&&i.y<h.y-2&&i.y>h.y-15),'a job description').s);
      const prices=row.filter(i=>i.x>=first.amount.x-3);
      const printed=one(prices,'a job amount');
      if(first.items.filter(i=>i.y<h.y-2&&i.y>bottom+2&&i.x>=first.amount.x-3&&isNum(i.s)).length)fail('an extra job amount needs review');
      if(/^Internal$/i.test(clean(printed.s))){
        log('Unbilled internal job (excluded from PO charges): '+code+' '+title);continue;
      }
      const net=moneyValue(printed.s);if(net<=0)fail('a billed job has an unsupported amount');
      printedLabour+=net;
      out.push({...mk(code+' '+title+' - vehicle '+identity.reg,1,net,'EA'),amount:net,tax:'GST Applied',supplierRef:identity.invoice});
    }
    if(!out.length||!cents(r2(printedLabour),labourTotal))fail('billed labour jobs do not reconcile to Total Labour');
    const labourCount=out.length;
    if(first.items.filter(i=>i.y<first.desc.y-2&&i.y>labourTotalHead.y+2&&i.x>=first.amount.x-3&&isNum(i.s)).length!==labourCount)fail('a labour amount has no matched billed job');
    let printedParts=0;
    for(const [n,page] of pageItems.entries()){
      const top=n===0?labourTotalHead.y:page.desc.y,bottom=n===0?0:partsTotalHead.y;
      const body=page.items.filter(i=>i.y<top-2&&i.y>bottom+2);
      const codes=body.filter(i=>/^BY[A-Z0-9-]+$/i.test(clean(i.s))&&i.x>first.operation.x-20&&i.x<page.desc.x-2).sort((a,b)=>b.y-a.y);
      for(const code of codes){
        const row=sameRow(body,code),detail=clean(one(row.filter(i=>Math.abs(i.x-page.desc.x)<3),'a parts description').s);
        const quantity=num(one(row.filter(i=>i.x>450&&i.x<500&&isNum(i.s)),'a parts quantity').s);
        const net=moneyValue(one(row.filter(i=>i.x>=page.amount.x-3&&isNum(i.s)),'an extended parts amount').s);
        if(quantity<=0||quantity>1e5||net<=0)fail('a parts quantity or extended amount is invalid');
        const unitCost=net/quantity;
        if(!cents(r2(unitCost*quantity),net))fail('parts quantities and extended amounts do not reconcile');
        printedParts+=net;
        out.push({...mk(clean(code.s)+' '+detail+' - vehicle '+identity.reg,quantity,unitCost,'EA'),amount:net,tax:'GST Applied',supplierRef:identity.invoice});
      }
      const printedAmounts=body.filter(i=>i.x>=page.amount.x-3&&isNum(i.s));
      if(printedAmounts.length!==codes.length)fail('a parts amount has no matched product row');
    }
    if(out.length===labourCount||!cents(r2(printedParts),partsTotal))fail('parts charges do not reconcile to Total Parts');
    const summary={labour:totalValue(last.items,/^Total Labour$/i),parts:totalValue(last.items,/^Total Parts$/i),pol:totalValue(last.items,/^Total POL$/i),sublet:totalValue(last.items,/^Total Sublet$/i),misc:totalValue(last.items,/^Total Misc$/i),gst:totalValue(last.items,/^Total GST$/i),total:totalValue(last.items,/^Total Invoice$/i)};
    find(last.items,/^TOTAL INCLUDES GST$/i);
    if(!cents(summary.labour,labourTotal)||!cents(summary.parts,partsTotal)||summary.pol!==0||summary.sublet!==0)fail('labour, parts or unsupported charge sections changed');
    const miscTotal=totalValue(last.items,/^Total - Misc$/i),miscHead=find(last.items,/^Total - Misc$/i);
    const miscBody=last.items.filter(i=>i.y<partsTotalHead.y-2&&i.y>miscHead.y+2);
    const roundingCode=find(miscBody,/^RND$/i),roundingDesc=find(miscBody,/^ROUNDING$/i);
    if(Math.abs(roundingCode.y-roundingDesc.y)>2)fail('rounding row is incomplete');
    const rounding=moneyValue(one(sameRow(miscBody,roundingCode).filter(i=>i.x>=last.amount.x-3&&isNum(i.s)),'the printed rounding amount').s);
    if(Math.abs(rounding)>.1||!cents(rounding,miscTotal)||!cents(rounding,summary.misc)||miscBody.filter(i=>i.x>=last.amount.x-3&&isNum(i.s)).length!==1)fail('miscellaneous charges are not a small printed rounding amount');
    const net=r2(labourTotal+partsTotal+rounding);
    if(!cents(r2(net+summary.gst),summary.total))fail('printed category totals, GST and total invoice do not reconcile');
    if(rounding!==0){
      const line=out[0],original=line.amount,adjusted=r2(original+rounding);
      if(adjusted<=0)fail('rounding cannot be combined with a positive service charge');
      line.description+=' (printed labour $'+original.toFixed(2)+'; invoice rounding '+(rounding<0?'-$':'$')+Math.abs(rounding).toFixed(2)+' applied; PO line $'+adjusted.toFixed(2)+')';
      line.amount=line.unitCost=adjusted;
    }
    for(const line of out){line.gstAmount=r2(line.amount*.1);line.grossAmount=r2(line.amount+line.gstAmount);}
    if(!cents(r2(out.reduce((s,i)=>s+i.amount,0)),net)||!cents(r2(out.reduce((s,i)=>s+i.gstAmount,0)),summary.gst))fail('per-line GST does not reconcile to the printed invoice');
    if(rounding!==0){
      const audit='Printed invoice rounding '+(rounding<0?'-$':'$')+Math.abs(rounding).toFixed(2)+' combined with first labour charge. Printed labour $'+labourTotal.toFixed(2)+', parts $'+partsTotal.toFixed(2)+'. Printed and PO totals: ex GST $'+net.toFixed(2)+', GST $'+summary.gst.toFixed(2)+', total $'+summary.total.toFixed(2)+'. Parts quantities and extended amounts retained; unit rates derived from extended amounts.';
      for(const line of out){line.roundingNote=audit;line.roundingExpectedCount=out.length;line.roundingOriginal={description:line.description,quantity:line.quantity,unitCost:line.unitCost};}
      log(audit);
    }
    const [day,month,year]=identity.date.split('/');
    const metadata={supplier:'Zupps Aspley Pty Ltd t/as BYD Aspley',invoiceNumber:identity.invoice,date:'20'+year+'-'+month+'-'+day};
    out.forEach(line=>line.documentMetadata=metadata);
    log('Read BYD Aspley: '+labourCount+' billed labour jobs and '+(out.length-labourCount)+' parts charges; $'+net.toFixed(2)+' ex GST + $'+summary.gst.toFixed(2)+' GST = $'+summary.total.toFixed(2)+'. Printed rounding included; unbilled Internal jobs excluded.');
    return out;
  }

  function parseMiddayAluminium(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    if(!all.some(i=>/^Midday Aluminium$/i.test(clean(i.s))))return null;
    const fail=why=>{throw Error('Could not read the Midday Aluminium document: '+why+'. Review the PDF before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},right=i=>i.x+i.w,used=new Set();
    const find=(items,re,label)=>{const i=one(items.filter(i=>re.test(clean(i.s))),label);used.add(i);return i;};
    const monetaryClaim=s=>/[$€£¥]|\b(?:fees?|charges?|prices?|costs?|freight|handling|surcharge|discount|GST|tax|credits?)\s*(?::|=|of|is)?\s*[+-]?\d/i.test(clean(s));
    const physical=s=>clean(s).replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|m|ft|lt|litres?|liters?|ml|kg|gms?|grams?|l)\b/gi,'');
    const financial=s=>monetaryClaim(s)||/\d[\d,]*\.\d+/.test(physical(s));
    const money=(i,label)=>{if(!/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(i.s)))fail(label+' must be a nonnegative printed cent amount');const n=num(i.s);if(!Number.isFinite(n)||n>1e8)fail(label+' is outside the supported range');used.add(i);return n;};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('multi-page or incomplete documents need review');
    if(all.some(i=>![i.x,i.y,i.w].every(Number.isFinite)))fail('positioned source text is required');
    if(new Set(all.map(i=>JSON.stringify([i.page,i.x,i.y,i.w,clean(i.s)]))).size!==all.length)fail('a source fragment is duplicated');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    const supplier=find(all,/^Midday Aluminium$/i,'supplier name'),abn=find(all,/^ABN:/i,'supplier ABN');
    if(clean(abn.s).replace(/\D/g,'')!=='77717989236')fail('supplier ABN changed');
    find(all,/^BSA LICENCE:\s*[\d ]+$/i,'supplier licence');find(all,/^Ph:\s*\+?[\d ()-]{6,}$/i,'supplier phone');
    const title=find(all,/^(?:QUOTE|INVOICE)$/i,'document title'),invoice=/^INVOICE$/i.test(clean(title.s));
    const description=find(all,/^Description of Works$/i,'description heading'),amountHead=find(all,/^Amount$/i,'amount heading'),gstHead=find(all,/^GST Amount$/i,'GST summary heading'),totalHead=find(all,invoice?/^TOTAL DUE$/i:/^TOTAL this Quote$/i,'gross total heading');
    if(!(supplier.y>title.y&&title.y>description.y&&description.x<amountHead.x&&Math.abs(description.y-amountHead.y)<2&&description.y>gstHead.y&&gstHead.y>totalHead.y))fail('document table or summary positions changed');
    const header=all.filter(i=>i.y<title.y-3&&i.y>description.y+3&&i.x>amountHead.x-40);
    const reference=one(header.filter(i=>/^\d+$/.test(clean(i.s))),'document number'),dateCell=one(header.filter(i=>/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(clean(i.s))),'document date');used.add(reference);used.add(dateCell);
    if(reference.y<=dateCell.y)fail('document number and date positions changed');
    const dm=clean(dateCell.s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/),calendar=new Date(Date.UTC(+dm[3],+dm[2]-1,+dm[1]));
    if(calendar.getUTCFullYear()!==+dm[3]||calendar.getUTCMonth()+1!==+dm[2]||calendar.getUTCDate()!==+dm[1])fail('document date is invalid');
    if(invoice){
      const numberLabel=find(all,/^Invoice #:\s*$/i,'invoice number heading'),dateLabel=find(all,/^Date:\s*$/i,'invoice date heading');
      if(Math.abs(numberLabel.y-reference.y)>2||right(numberLabel)>=reference.x||Math.abs(dateLabel.y-dateCell.y)>2||right(dateLabel)>=dateCell.x)fail('invoice number or date is outside its labelled field');
    }
    find(all,/^5\. GOODS AND SERVICES TAX - GST has been applied to this quotation\.$/i,'printed GST statement');
    const summary=(head,label)=>money(one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>right(head)+3&&isNum(i.s)),label),label);
    const gst=summary(gstHead,'GST total'),gross=summary(totalHead,'gross total');
    const body=all.filter(i=>i.y<description.y-2&&i.y>gstHead.y+10);
    const charges=body.filter(i=>isNum(i.s)&&i.x>amountHead.x-5&&i.x<right(amountHead)+40).sort((a,b)=>b.y-a.y);
    if(!charges.length)fail('no printed charges found');
    const out=[];
    for(let n=0;n<charges.length;n++){
      const charge=charges[n],upper=n?charges[n-1].y-2:description.y-2,lower=n+1<charges.length?charges[n+1].y+2:gstHead.y+10;
      const block=body.filter(i=>i.y<upper&&i.y>lower),tax=one(block.filter(i=>i.x>right(charge)+3&&Math.abs(i.y-charge.y)<2),'item GST marker');
      if(clean(tax.s)!=='GST')fail('a charge description or GST marker is missing');used.add(tax);
      const fragments=block.filter(i=>i.x<amountHead.x-10&&right(i)<amountHead.x-4).sort((a,b)=>b.y-a.y||a.x-b.x);
      const totalLabels=fragments.filter(i=>Math.abs(i.y-charge.y)<2&&/^Total$/i.test(clean(i.s)));
      if(totalLabels.length>1)fail('a total label is duplicated');totalLabels.forEach(i=>used.add(i));
      const detail=fragments.filter(i=>!totalLabels.includes(i));
      if(!detail.length||detail.some(i=>isNum(i.s)||financial(i.s)))fail('a work description is missing or contains an unsupported charge');
      const text=clean(detail.map(i=>i.s).join(' ')),net=money(charge,'line amount');if(net<=0)fail('a charge amount is invalid');detail.forEach(i=>used.add(i));
      const gstAmount=r2(net*.1);out.push({...mk(text,1,net,'EA'),amount:net,gstAmount,grossAmount:r2(net+gstAmount),tax:'GST Applied',supplierRef:clean(reference.s),documentMetadata:{supplier:'Midday Aluminium',supplierAbn:'77717989236',documentType:invoice?'Invoice':'Quote',...(invoice?{invoiceNumber:clean(reference.s)}:{quoteNumber:clean(reference.s)}),date:dm[3]+'-'+dm[2].padStart(2,'0')+'-'+dm[1].padStart(2,'0')}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned table cell needs review');
    const net=r2(out.reduce((s,i)=>s+i.amount,0)),calculatedGst=r2(out.reduce((s,i)=>s+i.gstAmount,0));
    if(!cents(calculatedGst,gst)||!cents(r2(net+gst),gross))fail('charges, GST and total do not reconcile');
    const bank=find(all,/^Account details for transfer:$/i,'payment account heading');find(all,/^BSB #\s*\d{3}\s*\d{3}$/i,'payment BSB');find(all,/^Account #\s*[\d ]+$/i,'payment account');find(all,/^Full payment due upon completion of works\.$/i,'payment terms');find(all,/^Terms:$/i,'terms heading');
    for(const i of all.filter(i=>/^\d+(?:\.\d+)?% Deposit in acceptance of quotation\.$/i.test(clean(i.s)))){const rate=Number(clean(i.s).match(/^[\d.]+/)[0]);if(!(rate>0&&rate<=100))fail('the deposit term is invalid');used.add(i);}
    const conditions=all.filter(i=>/^[1-5]\.\s+/.test(clean(i.s))&&i.y<totalHead.y-3);
    if(conditions.length!==5||conditions.some((i,n)=>clean([...conditions].sort((a,b)=>b.y-a.y)[n].s).slice(0,2)!==String(n+1)+'.'))fail('the numbered trading conditions are incomplete');
    if(bank.y>=description.y||conditions.some(i=>financial(i.s)))fail('payment instructions or conditions contain an unsupported charge');
    if(all.some(i=>!used.has(i)&&(isNum(i.s)||financial(i.s))))fail('an unassigned source amount, quantity or rate needs review');
    log('Read Midday Aluminium '+(invoice?'invoice':'quote')+': '+out.length+' lump-sum charge(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+gross.toFixed(2)+'. Full work descriptions retained; physical quantities, pickup status and payment terms are descriptive.');
    return out;
  }

  function parsePremierScaffolds(all) {
    if(!all.some(i=>/^Premier Scaffolds Brisbane Pty Ltd$/i.test(i.s.trim())))return null;
    const fail=why=>{throw Error('Could not read the Premier Scaffolds invoice: '+why+'. Review the PDF before adding lines.');};
    const clean=s=>String(s).replace(/\uE081/g,'(').replace(/\uE088/g,'-').replace(/\s+/g,' ').trim();
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const find=re=>one(all.filter(i=>re.test(clean(i.s))),'a required heading');
    if(new Set(all.map(i=>i.page)).size!==1)fail('multi-page invoices need review');
    find(/^28687536483$/);find(/^Tax Invoice$/i);
    const heading=find(/^Description$/i),band=all.filter(i=>Math.abs(i.y-heading.y)<2);
    const col=re=>one(band.filter(i=>re.test(clean(i.s))),'a table column');
    const qty=col(/^Quantity$/i),price=col(/^Price$/i),tax=col(/^Tax$/i),amount=col(/^Amount$/i);
    if(!(heading.x<qty.x&&qty.x<price.x&&price.x<tax.x&&tax.x<amount.x))fail('column order changed');
    const subtotalHead=find(/^Subtotal$/i),gstHead=find(/^Total GST 10%$/i),totalHead=find(/^Total$/i);
    if(!(heading.y>subtotalHead.y&&subtotalHead.y>gstHead.y&&gstHead.y>totalHead.y))fail('total positions changed');
    const money=h=>num(one(all.filter(i=>Math.abs(i.y-h.y)<2&&i.x>h.x+h.w&&isNum(i.s)),'a printed total').s);
    const subtotal=money(subtotalHead),gst=money(gstHead),total=money(totalHead);
    if(subtotal<=0||gst<0||total<=0||!cents(r2(subtotal+gst),total))fail('printed totals do not reconcile');
    const body=all.filter(i=>i.y<heading.y-2&&i.y>subtotalHead.y+2);
    const anchors=body.filter(i=>isNum(i.s)&&Math.abs(i.x+i.w-amount.x-amount.w)<2).sort((a,b)=>b.y-a.y);
    if(!anchors.length)fail('no item amounts found');
    let stage='';const out=[];
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],upper=n?(anchors[n-1].y+anchor.y)/2:heading.y-2,lower=n+1<anchors.length?(anchor.y+anchors[n+1].y)/2:subtotalHead.y+2;
      const row=body.filter(i=>i.y<upper&&i.y>lower);
      const desc=clean(row.filter(i=>i.x<qty.x-3).sort((a,b)=>b.y-a.y||a.x-b.x).map(i=>i.s).join(' '));
      const values=h=>row.filter(i=>isNum(i.s)&&Math.abs(i.x+i.w-h.x-h.w)<2);
      const rates=values(price),quantities=values(qty),taxes=row.filter(i=>i.x>=price.x+price.w+2&&i.x<tax.x+tax.w+3);
      const net=num(anchor.s),rate=num(one(rates,'an item price').s);
      if(!desc||net<0||rate<0)fail('an item is incomplete');
      if(!quantities.length){
        if(net!==0||rate!==0||taxes.length||!/^Stage\s+\d+\s*[-–—]/i.test(desc))fail('an unquantified row is not a zero-valued stage heading');
        stage=desc;continue;
      }
      const quantity=num(one(quantities,'an item quantity').s);
      if(quantity<=0||quantity>1e6||!cents(r2(quantity*rate),net)||Math.abs(net*100-Math.round(net*100))>1e-6)fail('quantity, price and amount do not reconcile');
      if(taxes.length!==1||clean(taxes[0].s)!=='10%'||Math.abs(taxes[0].x+taxes[0].w-tax.x-tax.w)>2)fail('an item tax rate is missing or unsupported');
      const gstAmount=r2(net*.1);
      out.push({...mk((stage?stage+' - ':'')+desc,quantity,rate,'EA'),amount:net,gstAmount,grossAmount:r2(net+gstAmount),tax:'GST Applied'});
    }
    if(!out.length||!cents(r2(out.reduce((s,i)=>s+i.amount,0)),subtotal)||!cents(r2(out.reduce((s,i)=>s+i.gstAmount,0)),gst))fail('item charges do not reconcile to subtotal and GST');
    // Account for every numeric table token, so an omitted row cannot pass silently.
    const numeric=body.filter(i=>isNum(i.s));
    if(numeric.length!==anchors.length*2+out.length)fail('unassigned item quantities or amounts need review');
    log('Read Premier Scaffolds: '+out.length+' charges; $'+subtotal.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Zero-valued stage heading retained in descriptions.');
    return out;
  }

  // The user confirmed line-based 10% GST for these exact PDF bytes. The normal
  // ten-cent correction limit continues to apply to every other document.
  const confirmedNutBoltGstCalculations = Object.freeze({
    '9cba067895ad2749226b1ff16fb6a6460b111ac2af8659a9ee14ca52aa4e5579':'line-gst-10-percent',
    '5dfb8e2c1d1a6358b1f50b3efc511f82aea29cde446f70e8f2f972a36d84c76e':'line-gst-10-percent',
    '712e67f0b6765e2a7ef2ba77b1bd5aa998102f99fc490eeef64ee5f60357f342':'line-gst-10-percent',
  });

  async function readNutBoltOrder(all, file) {
    try { return parseNutBolt(all); }
    catch (error) {
      if (!error.nutBoltGstConfirmationRequired) throw error;
      if (typeof file?.arrayBuffer !== 'function') throw error;
      if (!globalThis.crypto?.subtle) throw Error('The PDF identity could not be checked for its confirmed GST calculation. Read it in a secure browser window.');
      let hash;
      try { hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),value=>value.toString(16).padStart(2,'0')).join(''); }
      catch (_) { throw Error('The PDF identity could not be checked for its confirmed GST calculation. No larger correction was applied.'); }
      if (confirmedNutBoltGstCalculations[hash]!=='line-gst-10-percent') throw error;
      return parseNutBolt(all, true);
    }
  }

  function parseNutBolt(all, confirmedGstCorrection = false) {
    if(!all.some(i=>/^Nut\s*&\s*Bolt Factory$/i.test(i.s.trim())))return null;
    const fail=(why,confirmationRequired=false)=>{const error=Error('Could not read the Nut & Bolt Factory order: '+why+'. Review the PDF before adding any lines.');if(confirmationRequired)error.nutBoltGstConfirmationRequired=true;throw error;};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const one=(values,label)=>{if(values.length!==1)fail(label+' is missing or duplicated');return values[0];};
    const find=re=>one(all.filter(i=>re.test(clean(i.s))),'a required heading');
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    const originalFirst=all.filter(i=>i.page===1);
    if(!originalFirst.length)fail('multi-page order sequence is incomplete');
    const originalOrderHead=one(originalFirst.filter(i=>/^Order No\.:$/i.test(clean(i.s))),'first-page order number label'),originalDateHead=one(originalFirst.filter(i=>/^Date:$/i.test(clean(i.s))),'first-page order date label');
    const originalOrderValue=one(originalFirst.filter(i=>Math.abs(i.y-originalOrderHead.y)<2&&i.x>originalOrderHead.x+originalOrderHead.w+3&&i.x<originalDateHead.x-3&&/^\d+$/.test(clean(i.s))),'first-page order number'),originalDateValue=one(originalFirst.filter(i=>Math.abs(i.y-originalDateHead.y)<2&&i.x>originalDateHead.x+originalDateHead.w+3),'first-page order date');
    const orderNumber=clean(originalOrderValue.s),dateMatch=clean(originalDateValue.s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if(!dateMatch||Math.abs(originalOrderHead.y-originalDateHead.y)>2)fail('the order date or header positions are invalid');
    const orderCalendar=new Date(Date.UTC(+dateMatch[3],+dateMatch[2]-1,+dateMatch[1]));
    if(orderCalendar.getUTCFullYear()!==+dateMatch[3]||orderCalendar.getUTCMonth()!==+dateMatch[2]-1||orderCalendar.getUTCDate()!==+dateMatch[1])fail('the order date is not a calendar date');
    const orderDate=dateMatch[3]+'-'+dateMatch[2].padStart(2,'0')+'-'+dateMatch[1].padStart(2,'0');
    if(pages.length>1){
      if(pages.length>10||pages.some((p,n)=>p!==n+1))fail('multi-page order sequence is incomplete');
      const first=all.filter(i=>i.page===1);
      const orderLabel=one(first.filter(i=>/^Order No\.:$/i.test(clean(i.s))),'first-page order number label');
      const order=clean(one(first.filter(i=>Math.abs(i.y-orderLabel.y)<2&&i.x>orderLabel.x+orderLabel.w&&/^\d+$/.test(clean(i.s))),'first-page order number').s);
      const flat=[],columns=[/^Barcode\s*\/\s*Description$/i,/^Tax$/i,/^Qty$/i,/^Price\s*\$$/i,/^Total\s*\$$/i];
      let firstColumns;
      for(const page of pages){
        const items=all.filter(i=>i.page===page),last=page===pages.length;
        const heading=one(items.filter(i=>columns[0].test(clean(i.s))),'a multi-page table heading');
        const band=items.filter(i=>Math.abs(i.y-heading.y)<2);
        const heads=columns.map(re=>one(band.filter(i=>re.test(clean(i.s))),'a multi-page product column'));
        if(firstColumns&&heads.some((h,n)=>Math.abs(h.x-firstColumns[n].x)>2||Math.abs(h.w-firstColumns[n].w)>2))fail('multi-page columns changed');
        firstColumns=firstColumns||heads;
        one(items.filter(i=>clean(i.s)==='Page '+page+'/'+pages.length),'a page number');
        if(page>1){
          one(items.filter(i=>/^Nut\s*&\s*Bolt Factory$/i.test(clean(i.s))),'continuation supplier');
          one(items.filter(i=>clean(i.s)==='Order No.: '+order),'continuation order number');
        }
        const footer=one(items.filter(i=>/^Page \d+\/\d+$/.test(clean(i.s))),'a page footer');
        const count=items.filter(i=>/^No\. of Items\s*\(\s*\d+\s*\)$/i.test(clean(i.s)));
        if(last&&count.length!==1||!last&&count.length)fail('item count is not on the final page');
        const bottom=last?count[0].y+2:footer.y+10;
        const kept=items.filter(i=>page===1&&i.y>=heading.y-2||i.y<heading.y-2&&i.y>bottom||last&&i.y<=count[0].y+2);
        for(const item of kept)flat.push({...item,y:item.y+(pages.length-page)*1000,page:1});
      }
      all=flat;
    }
    const abns=all.filter(i=>/^A\.?B\.?N\.?\s*:/i.test(clean(i.s)));
    if(abns.length!==1||clean(abns[0].s).replace(/[.\s:]/g,'').toUpperCase()!=='ABN69162023538')fail('the supplier ABN is not recognised');
    find(/^Sales Order$/i);
    const combined=all.some(i=>/^Barcode\s*\/\s*Description$/i.test(clean(i.s)));
    const description=find(combined?/^Barcode\s*\/\s*Description$/i:/^Description$/i),band=all.filter(i=>Math.abs(i.y-description.y)<2);
    const head=re=>one(band.filter(i=>re.test(clean(i.s))),'a product column');
    const code=combined?description:head(/^Bar code$/i),tax=head(/^Tax$/i),qty=head(/^Qty$/i),price=head(/^Price\s*\$$/i),amount=head(/^Total\s*\$$/i);
    if(!((combined?code.x===description.x:code.x<description.x)&&description.x<tax.x&&tax.x<qty.x&&qty.x<price.x&&price.x<amount.x))fail('the product column order changed');
    const countHead=find(/^No\. of Items\s*\(\s*\d+\s*\)$/i);
    const subtotalHead=find(/^Subtotal$/i),gstHead=one(all.filter(i=>/^Tax$/i.test(clean(i.s))&&i.y<subtotalHead.y),'printed tax total'),totalHead=find(/^TOTAL inc GST$/i);
    if(!(description.y>countHead.y&&countHead.y>subtotalHead.y&&subtotalHead.y>gstHead.y&&gstHead.y>totalHead.y))fail('the product and total bands changed');
    const money=label=>{
      const value=num(one(all.filter(i=>Math.abs(i.y-label.y)<(combined&&/^Subtotal$/i.test(clean(label.s))?3:2)&&i.x>label.x+label.w+3&&isNum(i.s)),'a printed amount').s);
      if(!Number.isFinite(value)||Math.abs(value)>1e8||Math.abs(value*100-Math.round(value*100))>1e-6)fail('a printed amount has invalid precision');return value;
    };
    const subtotal=money(subtotalHead),gst=money(gstHead),total=money(totalHead);
    if(subtotal<0||gst<0||total<0||!cents(r2(subtotal+gst),total))fail('subtotal, GST and total do not reconcile');
    for(const re of [/^Discount$/i,/^Rounding$/i])if(money(find(re))!==0)fail('discount or rounding needs manual review');
    const paid=money(find(/^Total paid to date$/i)),balance=money(find(/^Balance$/i));
    if(paid<0||balance<0||paid>total||!cents(r2(total-paid),balance))fail('printed payments and balance do not reconcile to the source total');
    const body=all.filter(i=>i.y<description.y-2&&i.y>countHead.y+2),rows=[];
    for(const i of [...body].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=rows.find(r=>Math.abs(r.y-i.y)<2);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});}
    if(combined){
      const merged=[];
      for(const row of rows){
        if(row.t.some(i=>isNum(i.s)&&Math.abs(i.x+i.w-qty.x-qty.w)<2))merged.push(row);
        else {
          const prior=merged[merged.length-1];
          if(!prior||row.t.some(i=>i.x>=tax.x-3)||prior.y-row.y>25)fail('a wrapped description is not attached to a product');
          prior.t.push(...row.t);
        }
      }
      rows.splice(0,rows.length,...merged);
    }
    const out=[],notes=[];let printedQuantity=0;
    for(const row of rows){
      row.t.sort((a,b)=>a.x-b.x);
      const text=(left,right)=>clean(row.t.filter(i=>i.x>=left.x-3&&i.x<right.x-3).map(i=>i.s).join(' '));
      const left=combined?row.t.filter(i=>i.x<tax.x-3).sort((a,b)=>b.y-a.y||a.x-b.x):[];
      const productCode=combined?clean(left[0]?.s||''):text(code,description),detail=combined?clean(left.slice(1).map(i=>i.s).join(' ')):text(description,tax),taxCode=combined?clean(row.t.filter(i=>Math.abs(i.x-tax.x)<4).map(i=>i.s).join(' ')):text(tax,qty);
      const value=h=>num(one(row.t.filter(i=>isNum(i.s)&&Math.abs(i.x+i.w-h.x-h.w)<2),'a product quantity, price or amount').s);
      const quantity=value(qty),unitCost=value(price),net=value(amount);
      if(!productCode||!detail||quantity<=0||quantity>1e6||unitCost<0||unitCost>1e8||net<0||net>1e8||Math.abs(net*10000-Math.round(net*10000))>1e-5)fail('a product row is incomplete or invalid');
      if(!cents(r2(quantity*unitCost),r2(net)))fail('quantity times unit price differs from the line amount');
      printedQuantity+=quantity;
      if(/^NOTES?$/i.test(productCode)){
        if(unitCost!==0||net!==0)fail('a NOTE row has a nonzero charge');
        notes.push(detail);continue;
      }
      if(taxCode!=='GST')fail('a product tax code is unsupported');
      const gstAmount=r2(net*.1);
      out.push({...mk(productCode+' '+detail,quantity,unitCost,'EA'),amount:r2(net),gstAmount,grossAmount:r2(r2(net)+gstAmount),tax:'GST Applied'});
    }
    const printedCount=Number(clean(countHead.s).match(/\(\s*(\d+)\s*\)/)[1]);
    if(Math.abs(printedQuantity-printedCount)>1e-6)fail('the printed item quantity does not match the table');
    const calculatedNet=r2(out.reduce((n,i)=>n+i.amount,0)),expectedGst=r2(out.reduce((n,i)=>n+i.gstAmount,0)),calculatedTotal=r2(calculatedNet+expectedGst);
    const differences=[calculatedNet-subtotal,expectedGst-gst,calculatedTotal-total].map(v=>Math.abs(Math.round(v*100)));
    if(!out.length)fail('no product charges found');
    if(differences.some(Boolean)){
      const enabled=typeof $==='function'&&$('qrounding')?.checked;
      const beyondLimit=differences.some(v=>v>10),gstOnly=differences[0]===0&&differences[1]===differences[2],useConfirmedGst=confirmedGstCorrection===true&&beyondLimit&&gstOnly;
      if(!enabled||beyondLimit&&!useConfirmedGst)fail('totals do not reconcile: product charges total $'+calculatedNet.toFixed(2)+' ex GST but printed subtotal is $'+subtotal.toFixed(2)+'; calculated line GST $'+expectedGst.toFixed(2)+', printed GST $'+gst.toFixed(2)+'. Use calculated totals only for differences up to $0.10; larger GST differences require confirmation for this exact PDF',!!enabled&&beyondLimit&&gstOnly);
      const audit=useConfirmedGst
        ? 'User confirmed 10% GST for this PDF. Supplier printed: ex GST $'+subtotal.toFixed(2)+', GST $'+gst.toFixed(2)+', total $'+total.toFixed(2)+'. Calculated line GST: $'+expectedGst.toFixed(2)+'; calculated total $'+calculatedTotal.toFixed(2)+'. Total difference $'+(calculatedTotal>=total?'+':'')+r2(calculatedTotal-total).toFixed(2)+'. Source quantities, unit prices and ex GST amounts are unchanged. Supplier document unchanged.'
        : 'Small rounding discrepancy; PO calculated from printed quantities and unit prices. Supplier printed: ex GST $'+subtotal.toFixed(2)+', GST $'+gst.toFixed(2)+', total $'+total.toFixed(2)+'. PO calculated: ex GST $'+calculatedNet.toFixed(2)+', GST $'+expectedGst.toFixed(2)+', total $'+calculatedTotal.toFixed(2)+'. Total difference $'+r2(calculatedTotal-total).toFixed(2)+'. Supplier document unchanged.';
      out.forEach(i=>{i.roundingNote=audit;i.roundingExpectedCount=out.length;i.roundingOriginal={description:i.description,quantity:i.quantity,unitCost:i.unitCost};if(useConfirmedGst){i.taxEvidence='user-confirmed';i.gstCalculated=true;}});log('CALCULATED TOTALS: '+audit);
    }
    const documentMetadata={supplier:'Nut & Bolt Factory',supplierAbn:'69162023538',orderNumber,date:orderDate,documentType:'Sales Order'};
    out.forEach(i=>{i.supplierRef=orderNumber;i.documentMetadata=documentMetadata;});
    for(const note of notes)log('Document note (excluded from PO lines): '+note);
    log('Read Nut & Bolt Factory: '+out.length+' product charge(s); $'+calculatedNet.toFixed(2)+' ex GST + $'+expectedGst.toFixed(2)+' GST = $'+calculatedTotal.toFixed(2)+'. Zero-valued NOTE rows excluded.');
    return out;
  }


  // Jobfit service invoices put descriptions before Qty and print GST separately.
  // Keep medical appointment context; never infer charges from payment details.
  function parseJobfit(all) {
    if (!all.some(i => /Jobfit Health Group/i.test(i.s))) return null;
    const fail = why => { throw new Error('Could not read the Jobfit invoice: ' + why + '. Review the PDF before continuing.'); };
    const clean = s => String(s).replace(/\s+/g, ' ').trim();
    if (new Set(all.map(i => i.page)).size !== 1) fail('multi-page Jobfit invoices need review');
    const one = (list, label) => { if (list.length !== 1) fail(label + ' is missing or duplicated'); return list[0]; };
    const unique = re => one(all.filter(i => re.test(clean(i.s))), 'a required heading');
    const desc = unique(/^Description$/i);
    const band = all.filter(i => Math.abs(i.y - desc.y) < 2);
    const head = re => one(band.filter(i => re.test(clean(i.s))), 'a table column');
    const code = head(/^Item no\.$/i), date = head(/^Appt\. Date$/i), site = head(/^Conducted At$/i), type = head(/^Charge type$/i);
    const qty = head(/^Qty$/i), rate = head(/^Unit price$/i), gst = head(/^GST$/i), total = head(/^Total$/i);
    const heads = [code, desc, date, site, type, qty, rate, gst, total];
    if (heads.some((h,n) => n && h.x <= heads[n-1].x)) fail('the table column order changed');
    const rows = [];
    for (const i of [...all].sort((a,b) => b.y-a.y || a.x-b.x)) {
      const row = rows.find(r => Math.abs(r.y-i.y) < 2);
      if (row) row.t.push(i); else rows.push({y:i.y,t:[i]});
    }
    rows.forEach(r => r.t.sort((a,b) => a.x-b.x));
    const field = re => {
      const label = unique(re);
      const values = all.filter(i => Math.abs(i.y-label.y)<2 && i.x > label.x+label.w+2);
      return clean(one(values, 'an invoice identity field').s);
    };
    const abn = field(/^ABN$/i).replace(/\s/g,'');
    if (abn !== '40083014340') fail('the supplier ABN changed');
    const applicant = field(/^Applicant:$/i), reference = field(/^Invoice number:$/i);
    if (!/^SIN\d+$/.test(reference) || !applicant || /[<>\x00-\x1f]/.test(applicant)) fail('the applicant or invoice reference is invalid');
    const moneyAt = label => {
      const values = all.filter(i => Math.abs(i.y-label.y)<2 && i.x > label.x+label.w+2 && isNum(i.s));
      const value = num(one(values, 'a printed total').s);
      if (!Number.isFinite(value) || value<0 || value>1e8) fail('a printed total is invalid');
      return value;
    };
    const subtotalHead = unique(/^SUB-TOTAL$/i), gstHead = unique(/^ADD: GST$/i), totalHead = one(all.filter(i => i.y < desc.y-2 && /^TOTAL$/i.test(clean(i.s))), 'invoice total');
    const subtotal = moneyAt(subtotalHead), taxTotal = moneyAt(gstHead), grandTotal = moneyAt(totalHead);
    if (!(desc.y > subtotalHead.y && subtotalHead.y > gstHead.y && gstHead.y > totalHead.y)) fail('the totals order changed');
    if (!cents(r2(subtotal+taxTotal),grandTotal)) fail('the printed totals do not reconcile');
    for (const re of [/^WEEKEND SURCHARGE$/i,/^OTHER CHARGES$/i,/^CREDIT CARD FEE$/i]) {
      if (moneyAt(unique(re)) !== 0) fail('additional charges require review');
    }
    if (!cents(moneyAt(unique(/^TOTAL AMOUNT DUE INCLUDING CREDIT CARD FEE$/i)),grandTotal)) fail('the amount due differs from the invoice total');
    const chargeRows = rows.filter(r => r.y < desc.y-2 && r.y > subtotalHead.y+2);
    const out=[];
    for (const row of chargeRows) {
      if (row.t.some(i => /^(WEEKEND SURCHARGE|OTHER CHARGES)$/i.test(clean(i.s)))) continue;
      const cell = (left,right) => clean(row.t.filter(i => i.x>=left.x-2 && i.x<right.x-2).map(i=>i.s).join(' '));
      const itemCode=cell(code,desc), description=cell(desc,date), appointment=cell(date,site), location=cell(site,type), chargeType=cell(type,qty);
      const value = h => {
        const tokens=row.t.filter(i=>isNum(i.s)&&Math.abs(i.x+(i.w||0)-h.x-h.w)<3);
        return num(one(tokens,'a charge value').s);
      };
      const quantity=value(qty), unitCost=value(rate), gstAmount=value(gst), amount=value(total);
      if (!itemCode || !description || !/^\d{2}\/\d{2}\/\d{4}$/.test(appointment) || !location || !chargeType) fail('a charge description or appointment is incomplete');
      if (!(quantity>0 && quantity<=1e6 && unitCost>=0 && unitCost<=1e8 && amount>=0 && amount<=1e8 && gstAmount>=0)) fail('a charge value is invalid');
      if (!cents(r2(quantity*unitCost),amount)) fail('quantity times unit price differs from the printed charge');
      if (!cents(r2(amount*.1),gstAmount)) fail('a charge GST amount differs from 10%');
      out.push({...mk(`${itemCode} - ${description} - ${applicant} - ${appointment} - ${location} (${chargeType})`,quantity,unitCost,'EA'),
        amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',supplierRef:reference});
    }
    if (!out.length || !cents(r2(out.reduce((n,i)=>n+i.amount,0)),subtotal) || !cents(r2(out.reduce((n,i)=>n+i.gstAmount,0)),taxTotal)) fail('the charge lines do not reconcile to subtotal and GST');
    log('Read Jobfit service charges, retaining applicant and appointment details. Charges reconcile to subtotal, GST and total.');
    return out;
  }

  // Mainfreight consignment measurements are not billable quantities. Charges
  // sit in a separate right-hand dollar column beside the quote conditions.
  function parseMainfreight(all) {
    if(!all.some(i=>/mainfreight/i.test(i.s))||!all.some(i=>/^consignment\s+quote$/i.test(i.s)))return null;
    const fail=why=>{throw new Error('Could not read the Mainfreight quote: '+why+'. Check the PDF or paste the charge lines manually.');};
    const clean=s=>s.replace(/\s+/g,' ').trim(),out=[];
    for(const page of [...new Set(all.map(i=>i.page))]){
      const its=all.filter(i=>i.page===page),exclusive=its.filter(i=>/^total\s+exclusive$/i.test(clean(i.s)));
      if(!exclusive.length)continue;
      if(exclusive.length!==1)fail('Total Exclusive is duplicated');
      const readMoney=label=>{
        const symbols=its.filter(i=>Math.abs(i.y-label.y)<2&&i.x>label.x&&i.s==='$');
        if(symbols.length!==1)fail('a charge currency column is missing or duplicated');
        const values=its.filter(i=>Math.abs(i.y-label.y)<2&&i.x>symbols[0].x&&isNum(i.s));
        if(values.length!==1)fail('a charge amount is missing or duplicated');
        const value=num(values[0].s);if(value<0)fail('negative charges require review');
        return {value,x:symbols[0].x};
      };
      const subtotal=readMoney(exclusive[0]);
      const unique=re=>{const found=its.filter(i=>re.test(clean(i.s)));if(found.length!==1)fail('a charge or total is missing or duplicated');return found[0];};
      const gstHead=unique(/^gst\s*\(10(?:\.0+)?%\)$/i),totalHead=unique(/^total\s+inclusive$/i),freight=unique(/^freight$/i);
      const gst=readMoney(gstHead).value,total=readMoney(totalHead).value;
      if(subtotal.value<=0||!cents(r2(subtotal.value*.1),gst)||!cents(r2(subtotal.value+gst),total))fail('subtotal, GST and inclusive total do not reconcile');
      if(!(freight.y>exclusive[0].y&&exclusive[0].y>gstHead.y&&gstHead.y>totalHead.y))fail('the charge and total order is unrecognised');
      const dollars=its.filter(i=>i.s==='$'&&Math.abs(i.x-subtotal.x)<3&&i.y<=freight.y+2&&i.y>exclusive[0].y+2).sort((a,b)=>b.y-a.y);
      const lines=[];
      for(const dollar of dollars){
        const labelParts=its.filter(i=>Math.abs(i.y-dollar.y)<2&&i.x>=subtotal.x-150&&i.x<dollar.x).sort((a,b)=>a.x-b.x);
        const description=clean(labelParts.map(i=>i.s).join(' '));
        if(!description)fail('a charge amount has no description');
        const {value}=readMoney({x:Math.min(...labelParts.map(i=>i.x)),y:dollar.y});
        lines.push({...mk(description,1,value,'EA'),amount:value,tax:'GST Applied'});
      }
      if(!lines.length||!cents(r2(lines.reduce((s,i)=>s+i.amount,0)),subtotal.value))fail('charge amounts do not match Total Exclusive');
      const fuel=lines.filter(i=>/^faf\b/i.test(i.description));
      for(const line of fuel){
        const percent=line.description.match(/^faf\s*\((\d+(?:\.\d+)?)%\)$/i);
        const bases=lines.filter(i=>/^freight$/i.test(i.description));
        if(!percent||bases.length!==1||!cents(r2(bases[0].amount*num(percent[1])/100),line.amount))fail('fuel adjustment does not match the printed freight percentage');
      }
      const lineTax=r2(lines.reduce((s,i)=>s+r2(i.amount*.1),0));
      if(cents(lineTax,gst))out.push(...lines);
      else{
        const description='Mainfreight - '+lines.map(i=>i.description+' ($'+i.amount.toFixed(2)+' ex GST)').join('; ');
        out.push({...mk(description,1,subtotal.value,'EA'),amount:subtotal.value,gstAmount:gst,grossAmount:total,tax:'GST Applied'});
        log('Mainfreight: per-charge GST rounding differs from the printed GST. Kept the full charge breakdown in one PO line to match the quoted subtotal and inclusive total exactly.');
      }
    }
    if(!out.length)fail('the freight charge summary was not found');
    log('Read Mainfreight freight charges separately from consignment weights, volumes and dimensions. Charges reconcile to Total Exclusive, GST and Total Inclusive.');
    return out;
  }

  // Officeworks separates ordered/supplied quantities and prints unpriced
  // bundle contents followed by an explicit '(for ... parent code)' reference.
  // Its % marker identifies taxable charges; inclusive headings alone do not.
  function parseOfficeworks(all) {
    if(!all.some(i=>/officeworks/i.test(i.s)))return null;
    const fail=why=>{throw new Error('Could not read the Officeworks invoice: '+why+'. Check the PDF or paste the charge lines manually.');};
    const clean=s=>s.replace(/\s+/g,' ').trim(),out=[];
    for(const page of [...new Set(all.map(i=>i.page))]){
      const its=all.filter(i=>i.page===page),descHeads=its.filter(i=>/^description$/i.test(clean(i.s)));
      if(!descHeads.length)continue;
      if(descHeads.length!==1)fail('the description heading is duplicated');
      const desc=descHeads[0],band=its.filter(i=>Math.abs(i.y-desc.y)<3);
      const head=re=>{const f=band.filter(i=>re.test(clean(i.s)));if(f.length!==1)fail('a charge heading is missing or duplicated');return f[0];};
      const code=head(/^product\s+code$/i),rate=head(/^unit\s+price$/i),amount=head(/^total\s+amount$/i);
      const quantities=band.filter(i=>/^quantity$/i.test(clean(i.s))).sort((a,b)=>a.x-b.x);
      if(quantities.length!==2)fail('ordered and supplied quantities are missing or duplicated');
      const [ordered,supplied]=quantities;
      for(const [h,re] of [[ordered,/^ordered$/i],[supplied,/^supplied$/i]]){
        if(!its.some(i=>Math.abs(i.x-h.x)<5&&i.y<h.y&&h.y-i.y<18&&re.test(clean(i.s))))fail('the quantity subheadings are ambiguous');
      }
      if(!(code.x<desc.x&&desc.x<ordered.x&&ordered.x<supplied.x&&supplied.x<rate.x&&rate.x<amount.x))fail('the column order is unrecognised');
      const gstHeads=its.filter(i=>i.y<desc.y&&/^total\s+gst$/i.test(clean(i.s)));
      const totals=its.filter(i=>i.y<desc.y-20&&/^total\s+amount$/i.test(clean(i.s)));
      if(gstHeads.length!==1||totals.length!==1)fail('invoice totals are missing or duplicated');
      const footerValues=h=>its.filter(i=>Math.abs(i.y-h.y)<3&&i.x>=amount.x&&isNum(i.s));
      const totalValues=footerValues(totals[0]),gstValues=footerValues(gstHeads[0]);
      if(totalValues.length!==1||gstValues.length>1)fail('invoice totals are unreadable or duplicated');
      const total=num(totalValues[0].s),gst=gstValues.length?num(gstValues[0].s):0;
      if(total<=0||gst<0)fail('invoice totals are invalid');
      const rows=[],top=desc.y-18;
      its.filter(i=>i.y<top&&i.y>gstHeads[0].y+3).sort((a,b)=>b.y-a.y||a.x-b.x).forEach(i=>{
        const row=rows.find(r=>Math.abs(r.y-i.y)<3);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});
      });
      const fields=['code','desc','ordered','supplied','rate','amount'];
      const bounds=[(code.x+desc.x)/2,ordered.x-5,supplied.x-4,rate.x-8,amount.x-8];
      const lines=[],parents=new Map();let pending=null;
      for(const row of rows){
        row.t.sort((a,b)=>a.x-b.x);
        const cells=Object.fromEntries(fields.map(k=>[k,[]]));
        row.t.forEach(i=>{let n=0;while(n<bounds.length&&i.x>=bounds[n])n++;cells[fields[n]].push(i.s);});
        const text=k=>clean(cells[k].join(' '));
        if(!text('code')&&!cells.ordered.length&&!cells.supplied.length&&!cells.rate.length&&!cells.amount.length){
          if(!pending||!/^\(for\s+.+\)$/i.test(text('desc')))fail('a bundle reference has no unpriced component');
          const matches=[...parents.entries()].filter(([key])=>text('desc').endsWith(' '+key+')'));
          if(matches.length!==1)fail('a bundle component has no unique charged parent');
          matches[0][1].description+=' (includes '+pending.quantity+' x '+pending.code+' '+pending.description+')';
          pending=null;continue;
        }
        if(pending)fail('an unpriced component has no explicit parent reference');
        if(!text('code')||!text('desc')||!['ordered','supplied'].every(k=>cells[k].length===1&&isNum(cells[k][0])))fail('a product or quantity is missing or ambiguous');
        const quantity=num(text('supplied')),requested=num(text('ordered'));
        if(quantity<=0||requested<quantity)fail('the supplied quantity is invalid or requires back-order review');
        if(/\*\*/.test(text('code')+' '+text('desc')))fail('back-ordered items require review');
        if(!cells.rate.length&&!cells.amount.length){pending={code:text('code'),description:text('desc'),quantity};continue;}
        if(!['rate','amount'].every(k=>cells[k].length===1&&isNum(cells[k][0])))fail('a product price or amount is missing or ambiguous');
        const price=num(text('rate')),gross=num(text('amount')),taxable=/%/.test(text('code')+' '+text('desc'));
        if(price<0||gross<0||!cents(r2(quantity*price),gross))fail('supplied quantity times price does not match a product amount');
        const net=taxable?r2(gross/1.1):gross,tax=taxable?r2(gross-net):0;
        const key=text('code').replace(/%/g,'').trim();
        if(parents.has(key))fail('a charged product code is duplicated');
        const line={...mk(key+' '+text('desc').replace(/%/g,'').trim(),quantity,net/quantity,'EA'),amount:net,grossAmount:gross,gstAmount:tax,tax:taxable?'GST Applied':'No GST Applied'};
        parents.set(key,line);lines.push(line);
      }
      if(pending)fail('an unpriced component has no explicit parent reference');
      const sum=k=>r2(lines.reduce((s,i)=>s+i[k],0));
      if(!lines.length||!cents(sum('grossAmount'),total)||!cents(sum('gstAmount'),gst)||!cents(r2(sum('amount')+gst),total))fail('charged products and taxable markers do not reconcile to invoice total and GST');
      if(!cents(r2(lines.reduce((s,i)=>s+(i.tax==='GST Applied'?r2(i.amount*.1):0),0)),gst))fail('per-line GST rounding requires review');
      out.push(...lines);
    }
    if(!out.length)fail('the product table was not found');
    log('Read Officeworks supplied quantities and charged products. Kept explicitly linked bundle contents in the parent description. Used taxable markers and printed GST; reconciled invoice total.');
    return out;
  }

  // K1 prints a GST-inclusive invoice total without per-charge tax amounts.
  // If splitting its net/tax creates a cent mismatch, retain all printed detail
  // in one invoice charge instead of inventing a tax allocation across jobs.
  function parseK1Invoice(all) {
    if(!all.some(i=>/^k1\s+auto\s+motors$/i.test(i.s)))return null;
    const fail=why=>{throw new Error('Could not read the K1 invoice: '+why+'. Check the PDF or paste the charge lines manually.');};
    const clean=s=>s.replace(/\s+/g,' ').trim();
    const one=(items,label)=>{if(items.length!==1)fail(label+' is missing or duplicated');return items[0];};
    const money=(text,label)=>{if(!/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(clean(text)))fail(label+' must be a nonnegative printed amount with two decimals');return num(text);};
    if(new Set(all.map(i=>i.page)).size!==1)fail('multi-page invoices need review');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs manual review');
    const abn=one(all.filter(i=>/^ABN\b/i.test(i.s)),'supplier ABN');
    if(abn.s.replace(/\D/g,'')!=='50457650142')fail('supplier ABN changed');
    const invoiceHead=one(all.filter(i=>/^INVOICE NO\.$/i.test(clean(i.s))),'invoice number heading');
    const dateHead=one(all.filter(i=>/^DATE\.$/i.test(clean(i.s))),'invoice date heading');
    const labelled=(head,re,label)=>one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w&&re.test(clean(i.s))),label).s;
    const reference=clean(labelled(invoiceHead,/^K-\s*[A-Z0-9]+-\d+$/i,'invoice number')).replace(/^K-\s*/i,'K-');
    const date=labelled(dateHead,/^\d{1,2}\/\d{1,2}\/\d{4}$/,'invoice date');
    const [day,month,year]=date.split('/').map(Number),calendar=new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)fail('invoice date is invalid');
    const metadata={supplier:'K1 Auto Motors',invoiceNumber:reference,date:year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')};
    const identify=items=>items.map(i=>({...i,supplierRef:reference,documentMetadata:metadata}));
    const lines=[];let printedTotal=null;
    for(const page of [...new Set(all.map(i=>i.page))]){
      const its=all.filter(i=>i.page===page),heads=its.filter(i=>/^description$/i.test(clean(i.s)));
      if(!heads.length)continue;
      if(heads.length!==1)fail('the description heading is duplicated');
      const hDesc=heads[0],band=its.filter(i=>Math.abs(i.y-hDesc.y)<3);
      const head=re=>{const found=band.filter(i=>re.test(clean(i.s)));if(found.length!==1)fail('a column heading is missing or duplicated');return found[0];};
      const hQty=head(/^qty$/i),hRate=head(/^rate$/i),hAmount=head(/^amount$/i);
      if(!(hDesc.x<hQty.x&&hQty.x<hRate.x&&hRate.x<hAmount.x))fail('the charge column order is unrecognised');
      const totalHeads=its.filter(i=>/^total\s+inc(?:l(?:uding)?)?\.?\s+gst$/i.test(clean(i.s)));
      if(totalHeads.length!==1||printedTotal!==null)fail('the GST-inclusive total is missing or duplicated');
      const totalHead=totalHeads[0];
      const amounts=its.filter(i=>Math.abs(i.y-totalHead.y)<3&&i.x>totalHead.x&&(isNum(i.s)));
      if(amounts.length!==1)fail('the GST-inclusive total is unreadable');
      printedTotal=money(amounts[0].s,'GST-inclusive total');
      if(printedTotal<=0)fail('the total is not positive');
      const rows=[];
      its.filter(i=>i.y<hDesc.y-3&&i.y>totalHead.y+3).sort((a,b)=>b.y-a.y||a.x-b.x).forEach(i=>{
        const row=rows.find(r=>Math.abs(r.y-i.y)<3);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});
      });
      const bounds=[hQty.x-8,hRate.x-8,hAmount.x-8],fields=['desc','qty','rate','amount'];
      let current=null,section='',sectionCharged=true;
      for(const row of rows){
        // The template's unused rows contain dash placeholders, not charges.
        if(row.t.every(i=>/^[-–—]+$/.test(clean(i.s))))continue;
        const cells=Object.fromEntries(fields.map(k=>[k,[]]));
        row.t.sort((a,b)=>a.x-b.x).forEach(i=>{let n=0;while(n<bounds.length&&i.x>=bounds[n])n++;cells[fields[n]].push(i.s);});
        const text=k=>clean(cells[k].join(' '));
        const context=text('desc'),serviceHeading=/^(?:\d{2,3}K?\s*\+\s*)*\d{2,3}K SERVICE$/i.test(context);
        // Excel may print an amount dash on an otherwise unpriced service
        // heading. A billed row must still have every numeric cell present.
        const headingAmount=!cells.amount.length||cells.amount.length===1&&/^[-–—]+$/.test(clean(cells.amount[0]));
        if(serviceHeading&&!cells.qty.length&&!cells.rate.length&&headingAmount){
          if(!sectionCharged)fail('a service heading has no billed charges');
          section=context;sectionCharged=false;current=null;continue;
        }
        if(!['qty','rate','amount'].some(k=>cells[k].length)){
          if(!current||!context)fail('an incomplete charge row was found');
          current.description+=' '+context;continue;
        }
        if(!text('desc')||!['qty','rate','amount'].every(k=>cells[k].length===1&&isNum(cells[k][0])))fail('a charge quantity, rate or amount is missing or ambiguous');
        const quantity=num(text('qty')),unitCost=money(text('rate'),'unit rate'),amount=money(text('amount'),'charge amount');
        if(quantity<=0||quantity>1e6||unitCost<0||amount<0||!cents(r2(quantity*unitCost),amount))fail('quantity times rate does not match a charge amount');
        current={...mk((section?section+' - ':'')+text('desc'),quantity,unitCost,'EA'),amount};lines.push(current);sectionCharged=true;
      }
      if(!sectionCharged)fail('a service heading has no billed charges');
    }
    if(!lines.length||printedTotal===null||!cents(r2(lines.reduce((s,i)=>s+i.amount,0)),printedTotal))fail('charge amounts do not match the GST-inclusive total');
    // Keep each billed job separate. Nexvia calculates GST on each rounded
    // ex-GST charge, which may differ by a cent from an inclusive source line.
    const converted=lines.map(i=>{
      const amount=r2(i.amount/1.1),unitCost=amount/i.quantity,gstAmount=r2(amount*.1);
      if(Math.abs(unitCost-Number(unitCost.toFixed(4)))>1e-9)fail('a converted unit price needs more than four decimal places');
      return {...i,description:i.description+' [invoice $'+i.unitCost.toFixed(2)+' each incl GST; line $'+i.amount.toFixed(2)+' incl GST]',unitCost,amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied'};
    });
    const sum=key=>r2(converted.reduce((n,i)=>n+i[key],0));
    const net=sum('amount'),gst=sum('gstAmount'),total=sum('grossAmount');
    const differenceCents=Math.round(total*100)-Math.round(printedTotal*100);
    if(differenceCents!==0){
      const enabled=typeof $==='function'&&$('qrounding')?.checked;
      if(!enabled||Math.abs(differenceCents)>10)fail('separate PO lines calculate to $'+total.toFixed(2)+' including GST, compared with the printed $'+printedTotal.toFixed(2)+'. Use calculated totals only for differences up to $0.10');
      const audit='Small GST rounding difference; separate K1 jobs retained. Supplier printed total incl GST $'+printedTotal.toFixed(2)+'. PO calculated per line: ex GST $'+net.toFixed(2)+', GST $'+gst.toFixed(2)+', total $'+total.toFixed(2)+'. Total difference $'+(differenceCents/100).toFixed(2)+'. Original inclusive quantities and prices are retained in each line description. Supplier document unchanged.';
      converted.forEach(i=>{i.roundingNote=audit;i.roundingExpectedCount=converted.length;i.roundingOriginal={description:i.description,quantity:i.quantity,unitCost:i.unitCost};});
      log('CALCULATED TOTALS: '+audit);
    }
    log('Read K1 invoice: '+converted.length+' separate job line(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' GST = $'+total.toFixed(2)+'. Empty rows and unbilled recommendations excluded.');
    return identify(converted);
  }

  // Capral acknowledgements retain each printed order item, including repeated SKUs.
  function parseCapralOrderAcknowledgement(all) {
    const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
    const capral=all.some(i=>/^Capral Limited$/i.test(clean(i.s))||/^A\.?B\.?N\.?\s*78\s*004\s*213\s*692$/i.test(clean(i.s))),ack=all.some(i=>/^ORDER ACKNOWLEDGEMENT$/i.test(clean(i.s)));
    if(!capral)return null;
    if(!ack&&all.some(i=>/^Tax Invoice$/i.test(clean(i.s))))return null;
    const acknowledgementFrame=all.some(i=>/^Order (?:Number|Date)$/i.test(clean(i.s)))||[/^Item #$/i,/^Quantity$/i,/^Ordered$/i,/^Product Description$/i,/^Estimated$/i,/^Del\. Date$/i,/^Line Total$/i].every(re=>all.some(i=>re.test(clean(i.s))));
    if(!ack&&!acknowledgementFrame)return null;
    const fail=why=>{throw Error('Could not read the Capral order acknowledgement: '+why+'. Review the PDF before adding lines.');},one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];},find=(re,label)=>one(all.filter(i=>re.test(clean(i.s))),label),used=new Set();
    const financial=s=>/[$€£]\s*-?\s*\d|\b\d[\d,]*\.\d+\b/.test(clean(s));
    const financialClaim=s=>financial(s)&&/\b(?:freight|handling|cost|surcharge|GST|tax|levy|charges?|fees?|discount|subtotal|total|amount|price)\b/i.test(clean(s));
    const money=(s,label)=>{s=clean(s).replace(/^\$\s*/,'');if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(s))fail(label+' must be a nonnegative printed cent amount');const v=num(s);if(!Number.isFinite(v)||v>1e8)fail(label+' is outside the supported range');return v;};
    const calendar=(s,label)=>{const m=clean(s).match(/^(\d{2})\.(\d{2})\.(\d{4})$/);if(!m)fail(label+' is invalid');const d=new Date(Date.UTC(+m[3],+m[2]-1,+m[1]));if(d.getUTCFullYear()!==+m[3]||d.getUTCMonth()+1!==+m[2]||d.getUTCDate()!==+m[1])fail(label+' is not a calendar date');return m[3]+'-'+m[2]+'-'+m[1];};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page acknowledgement is supported');
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs review');
    find(/^Capral Limited$/i,'supplier name');find(/^ORDER ACKNOWLEDGEMENT$/i,'acknowledgement title');const abn=find(/^A\.?B\.?N\.?\b/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='78004213692')fail('supplier ABN changed');
    const beside=(head,label)=>one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+3&&i.x<head.x+260),label);
    const orderHead=find(/^Order Number$/i,'order number heading'),orderValue=beside(orderHead,'order number'),orderMatch=clean(orderValue.s).match(/^:\s*(\d+)$/);
    if(!orderMatch)fail('order number is incomplete');used.add(orderValue);const order=orderMatch[1];
    const dateHead=find(/^Order Date$/i,'order date heading'),dateValue=beside(dateHead,'order date'),dateMatch=clean(dateValue.s).match(/^:\s*(\d{2}\.\d{2}\.\d{4})$/);if(!dateMatch||orderHead.y<=dateHead.y)fail('order date is missing or header order changed');used.add(dateValue);const date=calendar(dateMatch[1],'order date');
    const pagesHead=find(/^Pages$/i,'page heading'),pagesValue=beside(pagesHead,'page count');if(clean(pagesValue.s)!==': 1 of 1')fail('the declared acknowledgement page is incomplete');used.add(pagesValue);
    const item=find(/^Item #$/i,'item heading'),band=all.filter(i=>Math.abs(i.y-item.y)<2),head=(re,label)=>one(band.filter(i=>re.test(clean(i.s))),label);
    const h={item,qty:head(/^Quantity$/i,'quantity heading'),desc:head(/^Product Description$/i,'description heading'),delivery:head(/^Estimated$/i,'estimated delivery heading'),price:head(/^Value$/i,'unit price heading'),amount:head(/^Line Total$/i,'line total heading')};
    if(Object.values(h).some((v,n,a)=>n&&v.x<=a[n-1].x))fail('table column order changed');
    const below=(head,re,label)=>one(all.filter(i=>i.y<head.y-3&&i.y>head.y-20&&Math.abs(i.x-head.x)<12&&re.test(clean(i.s))),label);
    const ordered=below(h.qty,/^Ordered$/i,'ordered quantity label'),delivery=below(h.delivery,/^Del\. Date$/i,'delivery date label'),priceAud=below(h.price,/^\(AUD\)$/i,'price currency'),amountAud=below(h.amount,/^\(AUD\)$/i,'line amount currency');
    const tableTop=Math.min(item.y,ordered.y,delivery.y,priceAud.y,amountAud.y)-3,subHead=find(/^Sub Total \(AUD\)$/i,'subtotal heading'),gstHead=find(/^Total GST \(AUD\)$/i,'GST heading'),totalHead=find(/^Invoice Total \(AUD\)$/i,'gross heading');
    if(!(tableTop>subHead.y&&subHead.y>gstHead.y&&gstHead.y>totalHead.y))fail('table or totals order changed');
    const totalFor=(head,label)=>{const v=one(all.filter(i=>Math.abs(i.y-head.y)<2&&i.x>head.x+head.w+3),label);used.add(head);used.add(v);return money(v.s,label);};
    const printedNet=totalFor(subHead,'printed subtotal'),printedGst=totalFor(gstHead,'printed GST'),printedGross=totalFor(totalHead,'printed gross');
    if(printedNet<=0||!cents(r2(printedNet*.1),printedGst)||!cents(r2(printedNet+printedGst),printedGross))fail('printed document subtotal, GST and gross do not reconcile');
    const body=all.filter(i=>i.y<tableTop&&i.y>subHead.y+3),qtyLeft=(h.item.x+h.item.w+h.qty.x)/2,descLeft=h.qty.x+h.qty.w+8,dateLeft=h.delivery.x-12,priceLeft=(h.delivery.x+h.delivery.w+h.price.x)/2,amountLeft=(h.price.x+h.price.w+h.amount.x)/2;
    const anchors=body.filter(i=>i.x<qtyLeft&&/^\d+$/.test(clean(i.s))).sort((a,b)=>b.y-a.y),out=[],seen=new Set();if(!anchors.length)fail('no complete order item rows found');
    for(let n=0;n<anchors.length;n++){
      const anchor=anchors[n],sequence=clean(anchor.s),lower=n+1<anchors.length?anchors[n+1].y+2:subHead.y+3,block=body.filter(i=>i.y<anchor.y+2&&i.y>lower),row=block.filter(i=>Math.abs(i.y-anchor.y)<2);if(seen.has(sequence)||Number(sequence)<=0||n&&Number(sequence)<=Number(clean(anchors[n-1].s)))fail('order item numbers are duplicated or out of order');seen.add(sequence);used.add(anchor);
      const qtyItems=row.filter(i=>i.x>=qtyLeft&&i.x<descLeft).sort((a,b)=>a.x-b.x),qtyText=clean(qtyItems.map(i=>i.s).join(' ')),q=qtyText.match(/^(\d+(?:,\d{3})*(?:\.\d+)?)\s+(EA)$/i);if(!q)fail('an ordered quantity or count unit is missing or unsupported');qtyItems.forEach(i=>used.add(i));
      const p=one(row.filter(i=>i.x>=priceLeft&&i.x<amountLeft),'unit price and unit'),rate=clean(p.s).match(/^(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s+\$\/EA$/i),a=one(row.filter(i=>i.x>=amountLeft),'extended line amount'),eta=one(row.filter(i=>i.x>=dateLeft&&i.x<priceLeft),'estimated delivery date');if(!rate)fail('the unit price or price unit is unsupported');calendar(eta.s,'estimated delivery date');[p,a,eta].forEach(i=>used.add(i));
      const quantity=num(q[1]),unitCost=money(rate[1],'unit price'),amount=money(a.s,'line amount');if(!(quantity>0&&quantity<=1e6&&unitCost>0&&amount>0)||!cents(r2(quantity*unitCost),amount))fail('ordered quantity, unit price and line total do not reconcile');
      const detail=block.filter(i=>i.x>=descLeft&&i.x<dateLeft).sort((a,b)=>b.y-a.y||a.x-b.x),description=clean(detail.map(i=>i.s).join(' '));if(!description||!detail.some(i=>Math.abs(i.y-anchor.y)<2)||detail.some((i,n)=>detail.slice(0,n).some(j=>Math.abs(i.x-j.x)<.5&&Math.abs(i.y-j.y)<.5))||detail.some(i=>/[$€£]|^-?\s*[\d,.]+$/.test(clean(i.s))||financialClaim(i.s)||/\b(?:additional charges?|discount|subtotal)\b/i.test(i.s)))fail('a product description is missing or contains an unsupported amount');detail.forEach(i=>used.add(i));
      if(!/^[A-Z0-9][A-Z0-9._/-]*\s+\S/i.test(description))fail('a source product code is incomplete');
      const gstAmount=r2(amount*.1);out.push({...mk(description+' (Capral order item '+sequence+')',quantity,unitCost,'EA'),amount,gstAmount,grossAmount:r2(amount+gstAmount),tax:'GST Applied',gstCalculated:true,supplierRef:order,sourceLineNumber:sequence,estimatedDeliveryDate:calendar(eta.s,'estimated delivery date'),documentMetadata:{supplier:'Capral Limited',supplierAbn:'78004213692',orderNumber:order,date,orderDate:date,documentType:'Order Acknowledgement'}});
    }
    if(body.some(i=>!used.has(i)))fail('an unassigned product or financial token needs review');
    const net=r2(out.reduce((s,i)=>s+i.amount,0)),gst=r2(out.reduce((s,i)=>s+i.gstAmount,0)),gross=r2(net+gst);if(!cents(net,printedNet))fail('order item amounts do not match the printed subtotal');
    if(all.some(i=>!used.has(i)&&financial(i.s)))fail('an unassigned header, footer or terms amount needs review');
    const differences=[net-printedNet,gst-printedGst,gross-printedGross].map(v=>Math.abs(Math.round(v*100)));
    if(differences.some(Boolean)){
      const enabled=typeof $==='function'&&$('qrounding')?.checked;if(!enabled||differences.some(v=>v>10))fail('document-level GST differs from calculated per-line GST; use calculated totals only for differences up to $0.10');
      const audit='Supplier printed: $'+printedNet.toFixed(2)+' ex GST + $'+printedGst.toFixed(2)+' GST = $'+printedGross.toFixed(2)+'. Calculated per-line GST: $'+gst.toFixed(2)+'; total $'+gross.toFixed(2)+'; difference '+(gross>=printedGross?'+':'')+r2(gross-printedGross).toFixed(2)+'. The supplier uses document-level GST rounding. Quoted quantities and unit prices are unchanged. Check Nexvia GST totals before saving.';
      out.forEach(i=>{i.roundingNote=audit;i.roundingExpectedCount=out.length;i.roundingOriginal={description:i.description,quantity:i.quantity,unitCost:i.unitCost};});log('CALCULATED TOTALS: '+audit);
    }
    log('Read Capral order acknowledgement: '+out.length+' separate item(s); $'+net.toFixed(2)+' ex GST + $'+gst.toFixed(2)+' calculated per-line GST = $'+gross.toFixed(2)+'. Printed order item numbers retained; totals use the selected rounding review option.');return out;
  }

  // Capral tax invoices have staggered S/O Item, Quantity, Value and Line Total
  // headings. Value includes $/UOM, while item sequence is not a quantity.
  function parseCapralInvoice(all) {
    if (!all.some(i=>/^capral\s+limited$/i.test(i.s)) || !all.some(i=>/^tax\s+invoice$/i.test(i.s))) return null;
    const fail=why=>{throw new Error('Could not read the Capral invoice: '+why+'. Check the PDF or paste the charge lines manually.');};
    const out=[],clean=s=>s.replace(/\s+/g,' ').trim();
    for(const page of [...new Set(all.map(i=>i.page))]){
      const its=all.filter(i=>i.page===page);
      const qtyHeads=its.filter(i=>/^quantity$/i.test(clean(i.s)));
      if(!qtyHeads.length)continue;
      if(qtyHeads.length!==1)fail('the quantity heading is duplicated');
      const hQty=qtyHeads[0],band=its.filter(i=>Math.abs(i.y-hQty.y)<12);
      const head=re=>{const found=band.filter(i=>re.test(clean(i.s)));if(found.length!==1)fail('a column heading is missing or duplicated');return found[0];};
      const hItem=head(/^item$/i),hDesc=head(/^product\s+description$/i),hRate=head(/^value$/i),hAmount=head(/^line\s+total$/i);
      if(!(hItem.x<hQty.x&&hQty.x<hDesc.x&&hDesc.x<hRate.x&&hRate.x<hAmount.x))fail('the column order is unrecognised');
      const money=re=>{
        const labels=its.filter(i=>re.test(clean(i.s)));
        if(labels.length!==1)fail('an invoice total is missing or duplicated');
        const values=its.filter(i=>Math.abs(i.y-labels[0].y)<3&&i.x>=hAmount.x&&isNum(i.s));
        if(values.length!==1)fail('an invoice total is unreadable or duplicated');
        return {value:num(values[0].s),y:labels[0].y};
      };
      const subtotal=money(/^sub\s*total\s*\(aud\)$/i),gst=money(/^total\s*gst\s*\(aud\)$/i),total=money(/^invoice\s*total\s*\(aud\)$/i);
      if(!cents(r2(subtotal.value*0.1),gst.value)||!cents(r2(subtotal.value+gst.value),total.value))fail('subtotal, GST and invoice total do not reconcile');
      const rows=[],top=Math.min(...band.map(i=>i.y))-3;
      its.filter(i=>i.y<top&&i.y>subtotal.y+3).sort((a,b)=>b.y-a.y||a.x-b.x).forEach(i=>{
        const row=rows.find(r=>Math.abs(r.y-i.y)<3);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});
      });
      const bounds=[hQty.x-10,hQty.x+(hQty.w||35)+5,hRate.x-12,hAmount.x-8];
      const fields=['sequence','qty','desc','rate','amount'],lines=[],seen=new Set();
      let current=null,lastY=top;
      const canonical=u=>/^(ea|each)$/i.test(u)?'EA':/^(m|lm|l\/m)$/i.test(u)?'LM':/^(m2|m²|sqm)$/i.test(u)?'M2':u.toUpperCase();
      for(const row of rows){
        if(row.t.some(i=>/^(security\s+alert|terms\s+of\s+payment:|how\s+to\s+pay)$/i.test(clean(i.s))))break;
        row.t.sort((a,b)=>a.x-b.x);
        const cells=Object.fromEntries(fields.map(k=>[k,[]]));
        row.t.forEach(i=>{let n=0;while(n<bounds.length&&i.x>=bounds[n])n++;cells[fields[n]].push(i.s);});
        const text=k=>clean(cells[k].join(' '));
        if(!['sequence','qty','rate','amount'].some(k=>cells[k].length)){
          if(!current||!text('desc')||lastY-row.y>24)fail('a wrapped description has no charge');
          current.description+=' '+text('desc');lastY=row.y;continue;
        }
        const q=text('qty').match(/^([\d,]+(?:\.\d+)?)\s*([a-z²\/]+)$/i);
        const rate=text('rate').match(/^(\$?[\d,]+(?:\.\d+)?)\s*\$?\s*\/\s*([a-z²\/]+)$/i);
        if(cells.sequence.length!==1||!/^\d+$/.test(text('sequence'))||seen.has(text('sequence')))fail('an item sequence is missing or duplicated');
        seen.add(text('sequence'));
        if(!q||!rate||!isUom(q[2])||!isUom(rate[2])||canonical(q[2])!==canonical(rate[2]))fail('a quantity, rate or unit is missing or ambiguous');
        if(cells.amount.length!==1||!isNum(text('amount'))||!text('desc'))fail('a description or line amount is unreadable');
        const quantity=num(q[1]),unitCost=num(rate[1]),amount=num(text('amount'));
        if(quantity<=0||unitCost<0||amount<0||!cents(r2(quantity*unitCost),amount))fail('quantity times rate does not match a line amount');
        current={...mk(text('desc'),quantity,unitCost,canonical(q[2])),amount};
        lines.push(current);lastY=row.y;
      }
      if(!lines.length||!cents(r2(lines.reduce((s,i)=>s+i.amount,0)),subtotal.value))fail('charge amounts do not match the subtotal');
      out.push(...lines);
    }
    if(!out.length)fail('the invoice charge table was not found');
    log('Read Capral tax invoice quantities, Value / UOM and Line Total. Excluded item sequences, security notices and payment details. Charges reconcile to subtotal, GST and invoice total.');
    return out;
  }

  // Velocity service orders list parts inside each job, labour only in the job
  // summary, and shop supplies only in the billed totals on a separate page.
  function parseVelocityService(all) {
    if (!all.some(i => /^velocity\s+truck\s+centres$/i.test(i.s))) return null;
    const fail = why => { throw new Error('Could not read the Velocity service order: '+why+'. Check the PDF or paste the charge lines manually.'); };
    const clean = s => s.replace(/\s+/g,' ').trim();
    const pages = [...new Set(all.map(i => i.page))].map(page => {
      const rows=[];
      all.filter(i => i.page===page).sort((a,b) => b.y-a.y || a.x-b.x).forEach(i => {
        const row=rows.find(r => Math.abs(r.y-i.y)<3);
        if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});
      });
      rows.forEach(r => r.t.sort((a,b) => a.x-b.x));
      return {page,rows};
    });
    const summaryPages=pages.filter(p => p.rows.some(r => r.t.some(i => /^billed$/i.test(clean(i.s)))) &&
      p.rows.some(r => r.t.some(i => /^shop\s+supplies$/i.test(clean(i.s)))));
    if(summaryPages.length!==1)fail('the billed totals page is missing or duplicated');
    const summary=summaryPages[0];
    const billed=summary.rows.flatMap(r => r.t).filter(i => /^billed$/i.test(clean(i.s)));
    if(billed.length!==1)fail('the Billed column is ambiguous');
    const readTotal = re => {
      const found=summary.rows.flatMap(r => r.t).filter(i => re.test(clean(i.s)) && i.x < billed[0].x);
      if(found.length!==1)fail('a billed total is missing or duplicated');
      const amounts=summary.rows.flatMap(r => r.t).filter(i => Math.abs(i.y-found[0].y)<3 && i.x>billed[0].x-25 && isNum(i.s));
      if(amounts.length!==1)fail('a billed total is unreadable or duplicated');
      return num(amounts[0].s);
    };
    const billedTotals={parts:readTotal(/^parts$/i),labor:readTotal(/^labor$/i),misc:readTotal(/^misc$/i),sublet:readTotal(/^sublet$/i)};
    const shop=readTotal(/^shop\s+supplies$/i),miscSupplies=readTotal(/^misc\s+supplies$/i);
    const subtotal=readTotal(/^subtotal$/i),gst=readTotal(/^gst$/i),total=readTotal(/^total$/i);
    const prepay=readTotal(/^prepay$/i),due=readTotal(/^total\s+due$/i);
    if(!cents(r2(Object.values(billedTotals).reduce((s,v)=>s+v,0)+shop+miscSupplies),subtotal) ||
      !cents(r2(subtotal*0.1),gst) || !cents(r2(subtotal+gst),total) || !cents(r2(total-prepay),due)) fail('billed categories, subtotal, GST or total due do not reconcile');
    const out=[],sums={parts:0,labor:0,misc:0,sublet:0};
    let job=null,table=null,jobLines=[],lastPart=null,aggregateCount=0;
    const jobs=new Set();
    const categoryValues = row => {
      const values={};
      for(const key of ['prepay','parts','labor','misc','sublet']){
        const matches=row.t.map(i=>clean(i.s).match(new RegExp('^'+key+':\\s*(\\$?[\\d,]+(?:\\.\\d+)?)$','i'))).filter(Boolean);
        if(matches.length!==1)fail('a job summary category is missing or duplicated');
        values[key]=num(matches[0][1]);
      }
      const amount=row.t.filter(i=>isNum(i.s)).pop();
      if(!amount)fail('a job total is unreadable');
      values.total=num(amount.s);
      if(!cents(r2(values.parts+values.labor+values.misc+values.sublet),values.total))fail('a job total does not reconcile');
      return values;
    };
    for(const p of pages.filter(p=>p.page<summary.page))for(const row of p.rows){
      const jobToken=row.t.find(i=>/^job\s*#\d+\b/i.test(clean(i.s)));
      if(jobToken){
        if(table || jobLines.length)fail('a job has no closing summary');
        const id=clean(jobToken.s).match(/^job\s*#(\d+)\b/i)[1];
        if(jobs.has(id))fail('a job number is duplicated');
        jobs.add(id);job=id;lastPart=null;
      }
      const header=res=>row.t.find(i=>res.test(clean(i.s)));
      if(header(/^qty$/i)&&header(/^item$/i)&&header(/^description$/i)&&header(/^unit\s+price$/i)&&header(/^extd\s+price$/i)){
        if(!job)fail('a parts table has no job number');
        table={qty:header(/^qty$/i),code:header(/^item$/i),desc:header(/^description$/i),price:header(/^unit\s+price$/i),amount:header(/^extd\s+price$/i)};
        continue;
      }
      if(row.t.some(i=>/^parts:\s*\$/i.test(clean(i.s)))){
        const values=categoryValues(row);
        if(row.t.some(i=>/^sold\s+operations\s+totals$/i.test(clean(i.s)))){
          aggregateCount++;
          if(table||jobLines.length||!Object.keys(sums).every(k=>cents(r2(sums[k]),values[k])))fail('sold operations totals do not match the jobs');
          continue;
        }
        if(!job||!table||!jobLines.length)fail('a job summary has no parts table');
        // Misc rows (e.g. grease and environmental levy) already appear in the
        // table. Never add that summary value again. Sublet needs its own layout.
        if(values.sublet!==0)fail('nonzero sublet charges require review');
        if(!cents(r2(jobLines.reduce((s,i)=>s+i.amount,0)),r2(values.parts+values.misc)))fail('parts and levies do not match their job summary');
        if(values.labor){const line=mk('Job '+job+' - Labour',1,values.labor,'EA');line.amount=values.labor;out.push(line);}
        Object.keys(sums).forEach(k=>{sums[k]+=values[k];});
        jobLines=[];table=null;lastPart=null;
        continue;
      }
      if(!table)continue;
      if(row.t.every(i=>/^page\s+\d+\s+of\s+\d+$/i.test(clean(i.s))))continue;
      const cells={qty:[],code:[],desc:[],price:[],amount:[]};
      const bounds=[table.code.x-8,table.desc.x-8,table.price.x-15,table.amount.x-8];
      const fields=['qty','code','desc','price','amount'];
      row.t.forEach(i=>{let n=0;while(n<bounds.length&&i.x>=bounds[n])n++;cells[fields[n]].push(i.s);});
      const text=k=>clean(cells[k].join(' '));
      if(!cells.qty.length&&!cells.price.length&&!cells.amount.length){
        if(!lastPart||!text('desc')||cells.code.length)fail('an incomplete parts row was found');
        lastPart.description+=' '+text('desc');continue;
      }
      if(!['qty','price','amount'].every(k=>cells[k].length===1&&isNum(cells[k][0]))||!text('code')||!text('desc'))fail('a parts quantity, price or description is missing or ambiguous');
      const quantity=num(text('qty')),price=num(text('price')),amount=num(text('amount'));
      if(quantity<=0||price<0||amount<0||!cents(r2(quantity*price),amount))fail('quantity times unit price does not match a parts amount');
      lastPart={...mk(text('code')+' - Job '+job+' - '+text('desc'),quantity,price,'EA'),amount};
      out.push(lastPart);jobLines.push(lastPart);
    }
    if(table||jobLines.length||!jobs.size||aggregateCount!==1)fail('the job tables or sold operations totals are incomplete');
    if(!Object.keys(sums).every(k=>cents(r2(sums[k]),billedTotals[k])))fail('job categories do not match the billed totals');
    for(const [label,amount] of [['Shop supplies',shop],['Misc supplies',miscSupplies]]){
      if(amount){const line=mk(label,1,amount,'EA');line.amount=amount;out.push(line);}
    }
    if(!cents(r2(out.reduce((s,i)=>s+i.amount,0)),subtotal))fail('the imported charges do not match the billed subtotal');
    log('Read Velocity service order parts, levies, job labour and billed supplies. Excluded job subtotals, payment amounts and terms. Charges reconcile to subtotal, GST and total.');
    return out;
  }

  // East Coast Apprenticeships invoices include wrapped worker/period/item
  // columns and supporting timesheets. Only the invoice charge table is billed.
  function parseEastCoast(all) {
    if(!all.some(i=>/east\s+coast\s+apprenticeships/i.test(i.s)))return null;
    const fail=why=>{throw Error('Could not read the East Coast invoice: '+why+'. Check the PDF or paste the invoice charge lines manually.');};
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    const moneyPattern=/^\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
    const money=(s,label)=>{if(!moneyPattern.test(clean(s)))fail(label+' must be a nonnegative printed cent amount');const value=num(s);if(!(value>=0&&value<=1e8))fail(label+' is outside the supported range');return value;};
    const chargeClaim=s=>/\b(?:GST|tax|freight|handling|cost|surcharge|levy|charges?|fees?|discount|subtotal|price)(?=\b|\d)/i.test(s);
    if(all.some(i=>/\b(?:USD|NZD|EUR|GBP|CAD|JPY|CNY|RMB|SGD|HKD)\b|US\$|NZ\$|€|£|¥/i.test(i.s)))fail('printed currency needs manual review');
    const pages=[...new Set(all.map(i=>i.page))].sort((a,b)=>a-b);
    if(pages.length>30||pages.some((p,n)=>p!==n+1))fail('the page sequence is incomplete or unsupported');
    const rowsOfPage=items=>{
      const rows=[];
      for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){
        const row=rows.find(r=>Math.abs(r.y-i.y)<3);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});
      }
      rows.forEach(r=>r.t.sort((a,b)=>a.x-b.x));return rows;
    };
    const pageRows=pages.map(page=>({page,items:all.filter(i=>i.page===page),rows:rowsOfPage(all.filter(i=>i.page===page))}));
    const isHeading=r=>[/^contractor\s+name$/i,/^period$/i,/^item$/i,/^qty$/i,/^rate$/i].every(re=>r.t.some(i=>re.test(clean(i.s))));
    const invoicePages=pageRows.filter(p=>p.rows.some(isHeading));
    if(!invoicePages.length)fail('the invoice charge table was not found');
    if(invoicePages.length!==1||invoicePages[0].page!==1)fail('multiple or misplaced invoice charge tables require review');
    const {items,rows}=invoicePages[0],find=(re,label)=>one(items.filter(i=>re.test(clean(i.s))),label);
    find(/^East Coast Apprenticeships$/i,'supplier name');
    const abn=find(/^ABN:/i,'supplier ABN');if(clean(abn.s).replace(/\D/g,'')!=='43640474751')fail('supplier ABN changed');
    const invoiceHead=find(/^Tax Invoice\b/i,'invoice number'),invoiceRow=one(rows.filter(r=>r.t.includes(invoiceHead)),'invoice number row');
    const invoiceText=clean(invoiceRow.t.filter(i=>i.x>=invoiceHead.x).map(i=>i.s).join(' ')),invoiceMatch=invoiceText.match(/^Tax Invoice\s+(\d+)$/i);
    if(!invoiceMatch)fail('the invoice number is incomplete or ambiguous');
    const invoice=invoiceMatch[1],headerUsed=new Set(invoiceRow.t.filter(i=>i.x>=invoiceHead.x));
    const headerValue=(re,label)=>{
      const head=find(re,label+' label'),row=one(rows.filter(r=>r.t.includes(head)),label+' row'),values=row.t.filter(i=>i.x>head.x+head.w+2);
      if(!values.length)fail(label+' is missing');values.forEach(i=>headerUsed.add(i));return clean(values.map(i=>i.s).join(' '));
    };
    const dateText=headerValue(/^Invoice Date:$/i,'invoice date'),dateMatch=dateText.match(/^(\d{2})\s*\.\s*(\d{2})\s*\.\s*(\d{4})$/);
    if(!dateMatch)fail('invoice date is invalid');
    const [,day,month,year]=dateMatch,calendar=new Date(Date.UTC(Number(year),Number(month)-1,Number(day)));
    if(calendar.getUTCFullYear()!==Number(year)||calendar.getUTCMonth()+1!==Number(month)||calendar.getUTCDate()!==Number(day))fail('invoice date is invalid');
    const sourcePoReference=headerValue(/^PO Number:$/i,'source PO reference'),headerDue=money(headerValue(/^Amount Due:$/i,'amount due'),'amount due');
    if(!/^(?:PO\s*)?[A-Za-z0-9][A-Za-z0-9 /._-]*$/.test(sourcePoReference))fail('source PO reference is invalid');
    // Supporting timesheet/history pages contain their own hours, totals and
    // approval history. They never supply invoice quantities or PO identity.
    for(const support of pageRows.filter(p=>p.page!==1)){
      if(!support.items.some(i=>/^(?:Timesheet|Timesheet History|Detailed Summary|Workplace Injuries)$/i.test(clean(i.s))))fail('an additional page is not a recognised supporting timesheet');
      if(support.items.some(i=>/\$/.test(i.s)||/^(?:Tax Invoice\b|Contractor Name$|Subtotal:|GST\s*-|Amount Due:|Balance Due:)/i.test(clean(i.s))))fail('an additional financial page needs review');
    }
    const hdr=one(rows.filter(isHeading),'invoice charge table'),heading=re=>one(hdr.t.filter(i=>re.test(clean(i.s))),'an invoice column');
    const h={worker:heading(/^contractor\s+name$/i),period:heading(/^period$/i),position:heading(/^position$/i),po:heading(/^(?:PO\s+)?number$/i),item:heading(/^item$/i),qty:heading(/^qty$/i),rate:heading(/^rate$/i)};
    if(/^number$/i.test(clean(h.po.s)))one(items.filter(i=>/^PO$/i.test(clean(i.s))&&Math.abs(i.x-h.po.x)<3&&i.y>hdr.y+3&&i.y<hdr.y+22),'the split PO number heading');
    const amountHeads=rows.filter(r=>Math.abs(r.y-hdr.y)<22).flatMap(r=>r.t).filter(i=>i.x>h.rate.x&&/^amount\s*\(ex(?:\s+gst\))?$/i.test(clean(i.s)));
    h.amount=one(amountHeads,'the ex-GST amount heading');
    if(!/gst\)/i.test(h.amount.s)&&!hdr.t.some(i=>i.x>h.rate.x&&/^gst\)$/i.test(clean(i.s))))fail('amounts are not labelled ex GST');
    const keys=['worker','period','position','po','item','qty','rate','amount'];
    if(!keys.every((key,n)=>!n||h[keys[n-1]].x<h[key].x))fail('the column order is unrecognised');
    const bounds=[h.period.x-4,h.position.x-4,h.po.x-4,h.item.x-4,h.qty.x-12,(h.qty.x+h.rate.x)/2,(h.rate.x+h.amount.x)/2];
    const bottom=one(rows.filter(r=>r.y<hdr.y&&r.t.some(i=>/^subtotal:$/i.test(clean(i.s)))),'the subtotal');
    const financialUsed=new Set(headerUsed);
    const footer=(re,label)=>{
      const row=one(rows.filter(r=>r.y<=bottom.y+3&&r.t.some(i=>re.test(clean(i.s)))),'an invoice '+label),head=one(row.t.filter(i=>re.test(clean(i.s))),'an invoice '+label+' label');
      const value=one(row.t.filter(i=>i.x>h.rate.x),'an invoice '+label+' amount');
      if(value===head)fail('an invoice '+label+' amount is missing');
      financialUsed.add(head);financialUsed.add(value);return {value:money(value.s,'printed '+label),y:row.y};
    };
    const netRow=footer(/^subtotal:$/i,'subtotal'),gstRow=footer(/^gst\s*-\s*10(?:\.0+)?%:$/i,'GST'),totalRow=footer(/^total:$/i,'total'),paidRow=footer(/^Amount Paid:$/i,'amount paid'),balanceRow=footer(/^Balance Due:$/i,'balance due');
    const subtotal=netRow.value,gst=gstRow.value,total=totalRow.value;
    if(!(hdr.y>netRow.y&&netRow.y>gstRow.y&&gstRow.y>totalRow.y&&totalRow.y>paidRow.y&&paidRow.y>balanceRow.y))fail('the financial totals positions changed');
    if(subtotal<=0||!cents(r2(subtotal+gst),total)||paidRow.value>total||!cents(r2(total-paidRow.value),balanceRow.value)||!cents(headerDue,balanceRow.value))fail('subtotal, printed GST, total or payment balances do not reconcile');
    const body=rows.filter(r=>r.y<hdr.y-3&&r.y>bottom.y+3),bodyUsed=new Set(body.flatMap(r=>r.t)),blocks=[];
    let current=null;
    for(const row of body){
      const cells=Object.fromEntries(keys.map(key=>[key,[]]));
      row.t.forEach(i=>{let n=0;while(n<bounds.length&&i.x>=bounds[n])n++;cells[keys[n]].push(i.s);});
      if(['qty','rate','amount'].some(key=>cells[key].length)){
        if(!['qty','rate','amount'].every(key=>cells[key].length===1))fail('a charge quantity, rate or amount is missing or ambiguous');
        const printedQuantity=clean(cells.qty[0]);
        if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(printedQuantity))fail('a printed charge quantity is invalid');
        const quantity=num(printedQuantity),unitCost=money(cells.rate[0],'printed rate'),amount=money(cells.amount[0],'printed charge amount');
        if(quantity<=0||quantity>1e6||!cents(r2(quantity*unitCost),amount))fail('quantity times rate does not match a charge amount');
        current={cells,quantity,unitCost,amount};blocks.push(current);
      }else{
        if(!current)fail('a wrapped description has no charge');
        for(const key of ['worker','period','position','po','item'])current.cells[key].push(...cells[key]);
      }
    }
    const periodDate=s=>{const [d,m,y]=s.split('/').map(Number),date=new Date(Date.UTC(y,m-1,d));if(date.getUTCFullYear()!==y||date.getUTCMonth()+1!==m||date.getUTCDate()!==d)fail('a billing period contains an invalid date');return date.getTime();};
    const documentMetadata={supplier:'East Coast Apprenticeships',supplierAbn:'43640474751',invoiceNumber:invoice,date:year+'-'+month+'-'+day,sourcePoReference};
    const out=blocks.map(b=>{
      const text=key=>clean(b.cells[key].join(' '));
      const period=text('period'),dates=period.match(/^(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2}\/\d{2}\/\d{4})$/);
      if(!text('worker')||!dates||!text('item'))fail('a worker, billing period or charge description is incomplete');
      if(periodDate(dates[1])>periodDate(dates[2]))fail('a billing period is reversed');
      for(const key of ['worker','position','po','item']){
        const value=text(key),checked=key==='item'?value.replace(/\bOvertime\s*-\s*\d+(?:\.\d+)?\b/gi,'Overtime'):value;
        if(/[$€£¥]/.test(value)||chargeClaim(value)&&/\d/.test(value)||key!=='po'&&/\d[\d,]*\.\d+/.test(checked))fail('a wrapped worker, position, PO or item field contains an unsupported financial claim');
      }
      const description=[text('worker'),period,text('position'),text('po')?'PO '+text('po'):'',text('item')].filter(Boolean).join(' - ');
      const measure=/\b(hourly|hours?|overtime)\b/i.test(text('item'))?'HR':/\ballowance\b/i.test(text('item'))?'EA':'',gstAmount=r2(b.quantity*b.unitCost*.1);
      return {...mk(description,b.quantity,b.unitCost,measure),amount:b.amount,gstAmount,gstCalculated:true,grossAmount:r2(b.amount+gstAmount),tax:'GST Applied',supplierRef:invoice,documentMetadata};
    });
    if(!out.length||!cents(r2(out.reduce((sum,line)=>sum+line.amount,0)),subtotal))fail('charge amounts do not match the subtotal');
    if(items.some(i=>!bodyUsed.has(i)&&!financialUsed.has(i)&&(/\$/.test(i.s)||i.y<hdr.y&&isNum(i.s))))fail('an unassigned financial quantity, rate or amount needs review');
    for(const row of rows){const remaining=row.t.filter(i=>!bodyUsed.has(i)&&!financialUsed.has(i));if(remaining.some(i=>chargeClaim(i.s))&&remaining.some(i=>/\d/.test(i.s)))fail('an unassigned financial charge needs review');}
    // This supplier can calculate tax before the extended charge is rounded.
    // Prefer that source-compatible method when it reconciles exactly; the
    // alternative printed-net method is supported only when its aggregate fits.
    // These are preview calculations, not assumptions about Nexvia's model.
    const rawGst=r2(out.reduce((sum,line)=>sum+line.gstAmount,0)),roundedNetGst=r2(out.reduce((sum,line)=>sum+r2(line.amount*.1),0));
    const useRoundedNet=!cents(rawGst,gst)&&cents(roundedNetGst,gst);
    if(useRoundedNet)for(const line of out){line.gstAmount=r2(line.amount*.1);line.grossAmount=r2(line.amount+line.gstAmount);}
    const calculatedGst=useRoundedNet?roundedNetGst:rawGst,calculatedTotal=r2(subtotal+calculatedGst),differenceCents=Math.round(calculatedTotal*100)-Math.round(total*100);
    const method=useRoundedNet?'rounded printed ex-GST line amounts':'printed quantities and rates before line rounding';
    if(differenceCents!==0){
      const enabled=typeof $==='function'&&$('qrounding')?.checked;
      if(!enabled||Math.abs(differenceCents)>10)fail('the source quantities and rates calculate preview GST $'+calculatedGst.toFixed(2)+' and total $'+calculatedTotal.toFixed(2)+', compared with printed GST $'+gst.toFixed(2)+' and total $'+total.toFixed(2)+'. Use calculated totals only for differences up to $0.10');
      const audit='Small GST rounding difference in preview; separate East Coast invoice charges retained. Supplier printed: ex GST $'+subtotal.toFixed(2)+', GST $'+gst.toFixed(2)+', total $'+total.toFixed(2)+'. Preview calculated from '+method+': ex GST $'+subtotal.toFixed(2)+', GST $'+calculatedGst.toFixed(2)+', total $'+calculatedTotal.toFixed(2)+'. Preview total difference $'+(differenceCents/100).toFixed(2)+'. Printed billed quantities, rates and ex-GST line amounts retained. Nexvia calculates its own tax. Supplier document unchanged.';
      out.forEach(i=>{i.roundingNote=audit;i.roundingExpectedCount=out.length;i.roundingOriginal={description:i.description,quantity:i.quantity,unitCost:i.unitCost};});log('CALCULATED TOTALS: '+audit);
    }
    log('Read East Coast Apprenticeships invoice '+invoice+': '+out.length+' separate charge(s); preview $'+subtotal.toFixed(2)+' ex GST + $'+calculatedGst.toFixed(2)+' GST = $'+calculatedTotal.toFixed(2)+'. Calculated GST basis: '+method+'. Worker names and billing periods retained; supporting timesheets and history excluded. Nexvia calculates its own tax.');
    return out;
  }

  // Order acknowledgements use Value as a unit price, with a $/UOM suffix.
  // The item sequence and estimated delivery date have their own columns;
  // centred Description headings do not mark that column's left edge.
  function parseOrderAcknowledgement(all) {
    const out=[];
    const clean=(s)=>s.replace(/\s+/g,' ').trim();
    for (const page of [...new Set(all.map(i=>i.page))]) {
      const rows=[];
      all.filter(i=>i.page===page).sort((a,b)=>b.y-a.y||a.x-b.x).forEach(i=>{
        const row=rows.find(r=>Math.abs(r.y-i.y)<3);
        if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});
      });
      rows.forEach(r=>r.t.sort((a,b)=>a.x-b.x));
      const hdr=rows.find(r=>[/^item\s*#$/i,/^quantity(?:\s+ordered)?$/i,/^product\s+description$/i,/^line\s+total(?:\s*\(aud\))?$/i]
        .every(re=>r.t.some(i=>re.test(clean(i.s)))));
      if(!hdr)continue;
      const fail=why=>{throw new Error('Could not read the order acknowledgement safely: '+why+'. Check the PDF or paste the item lines manually.');};
      const unique=(items,re,label)=>{
        const matches=items.filter(i=>re.test(clean(i.s)));
        if(matches.length!==1)fail(label+' is missing or duplicated');
        return matches[0];
      };
      const h={item:unique(hdr.t,/^item\s*#$/i,'Item #'),qty:unique(hdr.t,/^quantity(?:\s+ordered)?$/i,'Quantity Ordered'),
        desc:unique(hdr.t,/^product\s+description$/i,'Product Description'),
        date:unique(hdr.t,/^estimated(?:\s+del\.?\s*date)?$/i,'Estimated Del. Date'),
        price:unique(hdr.t,/^value(?:\s*\(aud\))?$/i,'Value'),amount:unique(hdr.t,/^line\s+total(?:\s*\(aud\))?$/i,'Line Total')};
      if(!['item','qty','desc','date','price','amount'].every((key,index,list)=>!index||h[list[index-1]].x<h[key].x))fail('unrecognised column order');
      const band=rows.filter(r=>Math.abs(r.y-hdr.y)<16).flatMap(r=>r.t);
      if(!/ordered/i.test(h.qty.s)&&!band.some(i=>/^ordered$/i.test(clean(i.s))&&Math.abs(i.x-h.qty.x)<12))fail('Quantity is not labelled Ordered');
      if(!/date/i.test(h.date.s)&&!band.some(i=>/^del\.?\s*date$/i.test(clean(i.s))&&Math.abs(i.x-h.date.x)<12))fail('the delivery date heading is incomplete');
      const headerTokens=band.filter(i=>['ordered','del. date','(aud)'].includes(clean(i.s).toLowerCase()));
      const top=Math.min(hdr.y,...headerTokens.map(i=>i.y))-3;
      const subtotals=rows.filter(r=>r.y<top&&r.t.some(i=>/^sub\s*total\s*\(aud\)$/i.test(clean(i.s))));
      if(subtotals.length!==1)fail('the AUD subtotal is missing or duplicated');
      const bottom=subtotals[0];
      const footer=(re,label)=>{
        const found=rows.filter(r=>r.y<=bottom.y+3&&r.t.some(i=>re.test(clean(i.s))));
        if(found.length!==1)fail(label+' is missing or duplicated');
        const values=found[0].t.filter(i=>i.x>h.amount.x&&isNum(i.s));
        if(values.length!==1)fail(label+' is unreadable or duplicated');
        return num(values[0].s);
      };
      const subtotal=footer(/^sub\s*total\s*\(aud\)$/i,'Subtotal');
      const gst=footer(/^total\s*gst\s*\(aud\)$/i,'GST');
      const total=footer(/^invoice\s*total\s*\(aud\)$/i,'Invoice Total');
      if(!cents(r2(subtotal+gst),total))fail('subtotal plus GST does not match Invoice Total');
      const bounds=[(h.item.x+(h.item.w||0)+h.qty.x)/2,h.qty.x+(h.qty.w||0)+8,
        h.date.x-12,(h.date.x+(h.date.w||0)+h.price.x)/2,(h.price.x+(h.price.w||0)+h.amount.x)/2];
      const fields=['item','qty','desc','date','price','amount'];
      const canonical=u=>/^(ea|each)$/i.test(u)?'EA':/^(m|lm|l\/m)$/i.test(u)?'LM':/^(m2|m²|sqm)$/i.test(u)?'M2':u.toUpperCase();
      const lines=[],seen=new Set();
      let current=null;
      for(const row of rows.filter(r=>r.y<top&&r.y>bottom.y+3)) {
        const cells=Object.fromEntries(fields.map(key=>[key,[]]));
        row.t.forEach(i=>{
          let index=0;while(index<bounds.length&&i.x>=bounds[index])index++;
          cells[fields[index]].push(i.s);
        });
        const text=key=>clean(cells[key].join(' '));
        if(!['item','qty','price','amount'].some(key=>cells[key].length)) {
          if(!current||!text('desc')||cells.date.length)fail('an item row is incomplete');
          current.description+=' '+text('desc');continue;
        }
        if(cells.item.length!==1||!/^\d+$/.test(text('item'))||seen.has(text('item')))fail('the item sequence is missing or duplicated');
        seen.add(text('item'));
        const qty=text('qty').match(/^(-?(?:\d[\d,]*(?:\.\d+)?|\.\d+))\s*([a-z²\/]+)$/i);
        const rate=text('price').match(/^(\$?-?(?:\d[\d,]*(?:\.\d+)?|\.\d+))\s*\$?\s*\/\s*([a-z²\/]+)$/i);
        if(!qty||!rate||!isUom(qty[2])||!isUom(rate[2]))fail('Quantity Ordered or Value / UOM is missing or ambiguous');
        if(canonical(qty[2])!==canonical(rate[2]))fail('the ordered quantity and price use different units');
        if(cells.amount.length!==1||!isNum(text('amount'))||!text('desc'))fail('a line amount or description is missing or ambiguous');
        const quantity=num(qty[1]),unitCost=num(rate[1]),amount=num(text('amount'));
        if(quantity<=0||unitCost<0||amount<0||!cents(r2(quantity*unitCost),amount))fail('quantity times unit price does not match Line Total');
        current={...mk(text('desc'),quantity,unitCost,canonical(qty[2])),amount};
        lines.push(current);
      }
      if(!lines.length||!cents(r2(lines.reduce((sum,line)=>sum+line.amount,0)),subtotal))fail('item amounts do not match the AUD subtotal');
      out.push(...lines);
    }
    if(out.length)log('Read order acknowledgement using Quantity Ordered, Value / UOM and Line Total. Kept product descriptions and finish; excluded item numbers, delivery dates, GST and terms. Item totals reconcile to the AUD subtotal.');
    return out.length?out:null;
  }

  // Panel quotes can carry both a sheet count and a separately billed M²
  // quantity. Read Per before choosing a quantity, and bound wrapped text by
  // the next item row rather than the nearest numeric baseline.
  function parseAreaPriceTable(all) {
    const out = [];
    const normalize = (s) => s.replace(/\s+/g, ' ').trim();
    for (const page of [...new Set(all.map((i) => i.page))]) {
      const rows = [];
      all.filter((i) => i.page === page).sort((a,b) => b.y-a.y || a.x-b.x).forEach((i) => {
        const row = rows.find((r) => Math.abs(r.y-i.y) < 3);
        if (row) row.t.push(i); else rows.push({ y:i.y, t:[i] });
      });
      rows.forEach((r) => r.t.sort((a,b) => a.x-b.x));
      const hdr = rows.find((r) => [/^(qty|quantity)$/i, /^stock\s*code$/i, /^description$/i, /^(m²|m2|sqm)$/i, /^per$/i]
        .every((re) => r.t.some((i) => re.test(normalize(i.s)))));
      if (!hdr) continue;
      const fail = (why) => { throw new Error('Could not read the Quantity / M² / Per quotation safely: '+why+'. Check the PDF or paste the item lines manually.'); };
      const unique = (list, re, label) => {
        const matches = list.filter((i) => re.test(normalize(i.s)));
        if (matches.length !== 1) fail(label+' is missing or duplicated');
        return matches[0];
      };
      const h = {
        qty:unique(hdr.t,/^(qty|quantity)$/i,'Quantity'), code:unique(hdr.t,/^stock\s*code$/i,'Stock Code'),
        desc:unique(hdr.t,/^description$/i,'Description'), area:unique(hdr.t,/^(m²|m2|sqm)$/i,'M²'),
        unit:unique(hdr.t,/^per$/i,'Per'),
      };
      const band = rows.filter((r) => Math.abs(r.y-hdr.y) < 14).flatMap((r) => r.t);
      h.price=unique(band,/^(ex\s*gst\s+)?price$/i,'Price');
      h.amount=unique(band,/^(ex\s*gst\s+)?amount$/i,'Amount');
      for (const key of ['price','amount']) {
        if (!/^ex\s*gst\s/i.test(h[key].s) && !band.some((i) => /^ex\s*gst$/i.test(normalize(i.s)) && Math.abs(i.x-h[key].x) < 14)) fail(key+' is not labelled Ex GST');
      }
      if (!['qty','code','desc','area','price','unit','amount'].every((key,index,list) => !index || h[list[index-1]].x < h[key].x)) fail('unrecognised column order');
      const dataTop = Math.min(hdr.y,h.price.y,h.amount.y)-3;
      const subtotals=rows.filter((r) => r.y < dataTop && r.t.some((i) => /^sub\s*total\s*\(excluding\s*gst\):?$/i.test(normalize(i.s))));
      if (subtotals.length !== 1) fail('the ex-GST subtotal is missing or duplicated');
      const bottom=subtotals[0];
      const totalCells=bottom.t.filter((i) => i.x > h.unit.x && isNum(i.s));
      if (totalCells.length !== 1) fail('the ex-GST subtotal is unreadable');
      // Numeric columns are right aligned; the description takes the broad
      // middle area, including dimensions and numbers in wrapped paragraphs.
      const bounds=[(h.qty.x+h.code.x)/2, h.desc.x-2,
        h.area.x-(h.price.x-h.area.x)/2,
        (h.area.x+(h.area.w||0)+h.price.x)/2,
        (h.price.x+(h.price.w||0)+h.unit.x)/2,
        (h.unit.x+(h.unit.w||0)+h.amount.x)/2];
      const fields=['qty','code','desc','area','price','unit','amount'];
      const lines=[];
      let current=null;
      for (const row of rows.filter((r) => r.y < dataTop && r.y > bottom.y+3)) {
        const cells=Object.fromEntries(fields.map((key) => [key,[]]));
        row.t.forEach((i) => {
          let index=0;
          while (index < bounds.length && i.x >= bounds[index]) index++;
          cells[fields[index]].push(i.s);
        });
        const text=(key) => normalize(cells[key].join(' '));
        const number=(key,optional=false) => {
          if (optional && !cells[key].length) return null;
          if (cells[key].length !== 1 || !isNum(cells[key][0])) fail(key+' contains a missing, duplicated or invalid value');
          return num(cells[key][0]);
        };
        const numeric= ['qty','area','price','amount'].some((key) => cells[key].length);
        if (!numeric) {
          if (cells.code.length || cells.unit.length || !current || !text('desc')) fail('an item row is incomplete');
          current.description+=' '+text('desc');
          continue;
        }
        const quantity=number('qty'), area=number('area',true), price=number('price'), amount=number('amount');
        const per=text('unit');
        if (!text('code') || !text('desc') || cells.unit.length !== 1 || !per) fail('an item is missing its code, description or Per value');
        if (quantity <= 0 || price < 0 || amount < 0) fail('an item has an unsupported quantity or negative charge');
        const byArea=/^(m2|m²|sqm)$/i.test(per);
        if (byArea ? !(area > 0) : area !== null) fail('M² and Per do not identify a single billing quantity');
        if (!byArea && !/^(ea|each|box|half litre)$/i.test(per)) fail('unsupported Per value "'+per+'"');
        const billed=byArea?area:quantity;
        if (!near(billed*price,amount)) fail('the quantity and printed rate do not reconcile with the line amount');
        // Supplier rates/areas are rounded for display. Preserve the printed
        // amount at the actual billing quantity, retaining the quoted rate for
        // review. Six decimals avoids losing cents on large item quantities.
        const adjusted=!cents(r2(billed*price),amount);
        const unitCost=adjusted?+(amount/billed).toFixed(6):price;
        if (!cents(r2(billed*unitCost),amount)) fail('the printed amount cannot be represented at this quantity');
        current={...mk(text('code')+' '+text('desc'),billed,unitCost,byArea?'M2':/^box$/i.test(per)?'BOX':'EA'),
          amount, sourceQuantity:quantity, sourceUnitPrice:price, sourcePer:per, check:byArea||adjusted?'check':'ok'};
        lines.push(current);
      }
      if (!lines.length || !cents(r2(lines.reduce((sum,line) => sum+line.amount,0)),num(totalCells[0].s))) fail('the item amounts do not match the ex-GST subtotal');
      const footerAmount = (re, label) => {
        const found=rows.filter((r) => r.y < bottom.y && r.t.some((i) => re.test(normalize(i.s))));
        if (!found.length) return null;
        if (found.length !== 1) fail(label+' is duplicated');
        const values=found[0].t.filter((i) => i.x > h.unit.x && isNum(i.s));
        if (values.length !== 1) fail(label+' is unreadable');
        return num(values[0].s);
      };
      const printedGst=footerAmount(/^gst\s*total:?$/i,'GST Total');
      const printedTotal=footerAmount(/^total:$/i,'Total');
      if (printedGst !== null || printedTotal !== null) {
        if (printedGst === null || printedTotal === null || !cents(r2(num(totalCells[0].s)+printedGst),printedTotal)) fail('the subtotal, GST and inclusive total do not reconcile');
        const lineGst=r2(lines.reduce((sum,line) => sum+r2(line.amount*0.1),0));
        const subtotalGst=r2(num(totalCells[0].s)*0.1);
        if (!cents(printedGst,lineGst) && !cents(printedGst,subtotalGst)) log('Check GST: PDF lists $'+printedGst.toFixed(2)+'; standard 10% GST gives $'+subtotalGst.toFixed(2)+'. The ex-GST item amounts are preserved; check tax in Nexvia before submitting.');
      }
      for (const line of lines) {
        const notes=[];
        if (/^half litre$/i.test(line.sourcePer)) notes.push('per Half Litre');
        if (/^(m2|m²|sqm)$/i.test(line.sourcePer)) notes.push('sheet quantity '+line.sourceQuantity+'; billed '+line.quantity+' m²');
        if (line.unitCost !== line.sourceUnitPrice) notes.push('quoted $'+line.sourceUnitPrice.toFixed(2)+'/'+line.sourcePer+'; rate adjusted to printed amount');
        if (notes.length) line.description+=' ['+notes.join('; ')+']';
      }
      out.push(...lines);
    }
    if (out.length) log('Read Quantity / Stock Code / Description / M² / Ex GST Price / Per / Ex GST Amount columns. M²-priced items use their area; sheet counts remain in the description. Item amounts reconcile to the ex-GST subtotal. Check yellow area/rate adjustments against the PDF.');
    return out.length?out:null;
  }

  // Hire quotes offer alternative Daily / Weekly rates rather than an Amount
  // column. Pick a rate schedule only when it reconciles to Rental Total.
  function parseHireTable(all) {
    const out = [];
    const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    for (const page of [...new Set(all.map((i) => i.page))]) {
      const rows = [];
      all.filter((i) => i.page === page).sort((a,b) => b.y-a.y || a.x-b.x).forEach((i) => {
        const row = rows.find((r) => Math.abs(r.y-i.y) < 3);
        if (row) row.t.push(i); else rows.push({ y:i.y, t:[i] });
      });
      rows.forEach((r) => r.t.sort((a,b) => a.x-b.x));
      const header = rows.find((r) => ['qty','rental no','description','daily','weekly','items']
        .every((name) => r.t.some((i) => normalize(i.s) === name)));
      if (!header) continue;
      const fail = (reason) => { throw new Error('Could not read the hire quotation safely: ' + reason + '. Check the quoted rental period and charges, or paste the item lines manually.'); };
      const h = Object.fromEntries(['qty','rental no','description','daily','weekly','items']
        .map((name) => [name, header.t.find((i) => normalize(i.s) === name)]));
      if (!(h.qty.x < h['rental no'].x && h['rental no'].x < h.description.x &&
        h.description.x < h.daily.x && h.daily.x < h.weekly.x && h.weekly.x < h.items.x)) fail('unrecognised column order');
      const rentalRow = rows.find((r) => r.y < header.y && r.t.some((i) => i.x >= h.daily.x && /^rental total:?$/i.test(i.s)));
      if (!rentalRow) fail('Rental Total is missing');
      const rentalHeading = rentalRow.t.find((i) => i.x >= h.daily.x && /^rental total:?$/i.test(i.s));
      // Contract terms can repeat Environmental Levy / Damage Waiver on the
      // same page. Financial summary labels align with Rental Total at right.
      const summaryRows = rows.filter((r) => r.y <= rentalRow.y+3);
      const summaryHeading = (i, re) => Math.abs(i.x-rentalHeading.x) < 24 && re.test(i.s);
      const summary = (re, label) => {
        const found = summaryRows.filter((r) => r.t.some((i) => summaryHeading(i,re)));
        if (found.length !== 1) fail(label + ' is missing or duplicated');
        const heading = found[0].t.find((i) => summaryHeading(i,re));
        const amounts = found[0].t.filter((i) => i.x > heading.x && isNum(i.s));
        if (amounts.length !== 1) fail(label + ' has an unreadable or duplicated amount');
        return num(amounts[0].s);
      };
      const totals = {
        rental:summary(/^rental total:?$/i,'Rental Total'),
        transport:summary(/^transport:?$/i,'Transport'),
        additional:summary(/^additional charges:?$/i,'Additional Charges'),
        environmental:summary(/^environmental levy:?$/i,'Environmental Levy'),
        waiver:summary(/^damage waiver:?$/i,'Damage Waiver'),
        gst:summary(/^gst:?$/i,'GST'), total:summary(/^total:?$/i,'Total'),
      };
      const centre = (i) => i.x+(i.w || i.s.length*5)/2;
      const limits = [(centre(h.qty)+centre(h['rental no']))/2,
        (centre(h['rental no'])+h.description.x)/2,
        (h.description.x+(h.description.w || 0)+h.daily.x)/2,
        (centre(h.daily)+centre(h.weekly))/2, (centre(h.weekly)+centre(h.items))/2];
      const fields = ['qty','code','description','daily','weekly','items'];
      const rentals = [], charges = [];
      let last;
      for (const row of rows.filter((r) => r.y < header.y-3 && r.y > rentalRow.y+3)) {
        const cells = Object.fromEntries(fields.map((key) => [key, []]));
        row.t.forEach((i) => {
          let index=0;
          while (index < limits.length && i.x >= limits[index]) index++;
          cells[fields[index]].push(i.s);
        });
        const text = (key) => cells[key].join(' ').trim();
        const number = (key) => {
          if (!cells[key].length) return NaN;
          if (cells[key].length !== 1 || !isNum(cells[key][0])) fail(key + ' contains multiple or invalid values');
          return num(cells[key][0]);
        };
        const quantity=number('qty'), daily=number('daily'), weekly=number('weekly'), amount=number('items');
        if (!Number.isFinite(quantity)) {
          if ([daily,weekly,amount].some(Number.isFinite)) fail('an item quantity is missing');
          if (last && text('description') && row.y > last.y-22) { last.description += ' ' + text('description'); continue; }
          if (row.t.length) fail('an item description has no quantity');
          continue;
        }
        const description = [text('code'),text('description')].filter(Boolean).join(' ').trim();
        if (!description || quantity <= 0) fail('an item has no description or a non-positive quantity');
        const item={description,quantity,daily,weekly,amount,y:row.y};
        if (Number.isFinite(amount)) {
          if (Number.isFinite(daily) || Number.isFinite(weekly)) fail('an item has both rental rates and an Items amount');
          // This layout does not label Items as a unit price or extended amount.
          // Quantities above one require review rather than guessing the basis.
          if (quantity !== 1) fail('the basis of a multiple-quantity Items charge is ambiguous');
          charges.push(item);
        } else {
          if (!Number.isFinite(daily) && !Number.isFinite(weekly)) fail('a rental rate is missing');
          rentals.push(item);
        }
        last=item;
      }
      if (!rentals.length) fail('no equipment rental lines were found');
      const sum = (list, amount) => r2(list.reduce((total,item) => total+amount(item),0));
      const dateCells = rentalRow.t.filter((i) => i.x < rentalHeading.x && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(i.s));
      const parseDate = (value) => {
        const [day,month,year] = value.split('/').map(Number);
        const stamp = Date.UTC(year,month-1,day), date = new Date(stamp);
        if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month-1 || date.getUTCDate() !== day) return NaN;
        return stamp;
      };
      if (dateCells.length !== 2) fail('the quoted start/end dates are missing or duplicated');
      const days = (parseDate(dateCells[1].s)-parseDate(dateCells[0].s))/86400000;
      if (!Number.isInteger(days) || days <= 0) fail('the quoted rental dates are invalid or not in increasing order');
      const periods = { daily:days, weekly:days%7 === 0 ? days/7 : NaN };
      const schedules = ['daily','weekly'].filter((key) => Number.isFinite(periods[key]) &&
        rentals.every((item) => Number.isFinite(item[key])) &&
        cents(sum(rentals,(item) => r2(item.quantity*item[key]*periods[key])),totals.rental));
      if (!schedules.length || schedules.length > 1 && rentals.some((item) => !cents(item.daily*periods.daily,item.weekly*periods.weekly))) {
        fail('Daily / Weekly rates do not uniquely reconcile with Rental Total for the quoted dates');
      }
      const basis=schedules[0], count=periods[basis], periodName=basis==='weekly'?'week':'day';
      const lines=rentals.map((item) => {
        const rate=item[basis], periodPrice=+(rate*count).toFixed(4);
        const details=count > 1 ? ` (${count} ${periodName}s @ $${rate.toLocaleString('en-AU',{minimumFractionDigits:2,maximumFractionDigits:4})}/${periodName}; ${dateCells[0].s} to ${dateCells[1].s})` : '';
        const line=mk(item.description+details,item.quantity,periodPrice,'EA');
        line.amount=r2(item.quantity*periodPrice);line.check='check';return line;
      });
      const chargeLines=charges.map((item) => ({...mk(item.description,1,item.amount,'EA'),amount:item.amount}));
      const isEnvironmental=(line) => /environmental\s+levy/i.test(line.description);
      const isWaiver=(line) => /damage\s+waiver/i.test(line.description);
      const isTransport=(line) => !/fuel\s+levy/i.test(line.description) && /^(delivery|pickup|pick up)\b/i.test(line.description);
      if (!cents(sum(chargeLines.filter(isTransport),(item)=>item.amount),totals.transport)) fail('Transport does not match the itemised charges');
      if (!cents(sum(chargeLines.filter((item)=>!isTransport(item)&&!isEnvironmental(item)&&!isWaiver(item)),(item)=>item.amount),totals.additional)) fail('Additional Charges do not match the itemised charges');
      for (const [label, amount, match] of [['Environmental Levy',totals.environmental,isEnvironmental],['Damage Waiver',totals.waiver,isWaiver]]) {
        const existing=chargeLines.filter(match);
        if (existing.length) { if (!cents(sum(existing,(item)=>item.amount),amount)) fail(label+' does not match the itemised charge'); }
        else if (amount) chargeLines.push({...mk(label,1,amount,'EA'),amount,check:'check'});
      }
      lines.push(...chargeLines);
      if (!cents(sum(lines,(item)=>item.amount),r2(totals.total-totals.gst))) fail('the item sum does not match Total less GST');
      out.push(...lines);
      log('Read hire quotation using '+basis+' rates reconciled to Rental Total for '+dateCells[0].s+' to '+dateCells[1].s+' ('+count+' '+periodName+(count===1?'':'s')+'). Equipment quantity is preserved; the unit price covers the quoted period. Included itemised charges and summary-only levies once.');
    }
    return out.length ? out : null;
  }

  // Some service invoices print per-charge GST beside a GST-inclusive Amount.
  // Use the printed tax, including zero, rather than applying a document-wide rate.
  function parseGstAmountTable(all) {
    const out = [];
    const end = (i) => i.x + (i.w || i.s.length * 5);
    for (const page of [...new Set(all.map((i) => i.page))]) {
      const rows = [];
      all.filter((i) => i.page === page).sort((a,b) => b.y-a.y || a.x-b.x).forEach((i) => {
        const row = rows.find((r) => Math.abs(r.y-i.y) < 3);
        if (row) row.t.push(i); else rows.push({y:i.y,t:[i]});
      });
      rows.forEach((r) => r.t.sort((a,b) => a.x-b.x));
      const hdr = rows.find((r) => ['description','gst','amount'].every((s) => r.t.some((i) => i.s.toLowerCase() === s)) &&
        !r.t.some((i) => /^(qty|quantity|rate|unit\s*(price|cost))$/i.test(i.s)));
      if (!hdr) continue;
      if (all.some((i) => i.page === page && Math.abs(i.y-hdr.y) < 12 && /^(qty|quantity|rate|price|unit\s*(price|cost))$/i.test(i.s))) continue;
      const desc = hdr.t.find((i) => /^description$/i.test(i.s));
      const gst = hdr.t.find((i) => /^gst$/i.test(i.s));
      const amount = hdr.t.find((i) => /^amount$/i.test(i.s));
      if (!(desc.x < gst.x && gst.x < amount.x)) continue;
      const fail = (why) => { throw new Error('Could not read the Description / GST / Amount invoice: '+why+'. Check the PDF or paste the lines manually.'); };
      const tol = Math.min(25, (end(amount)-end(gst))/3);
      const readMoney = (tokens, field) => {
        if (!tokens.length) return null;
        const value = tokens.map((i) => i.s).join('').replace(/\s/g,'');
        if (!isNum(value)) fail('the '+field+' value is missing or ambiguous');
        return num(value);
      };
      const printedTotals = rows.map((row,index) => {
        const text = row.t.map((i) => i.s).join(' ');
        if (!/^total\s+amount\b/i.test(text)) return null;
        const nearby = [text,...rows.slice(index+1,index+3).filter((r) => row.y-r.y < 18).map((r) => r.t.map((i) => i.s).join(' '))].join(' ');
        if (!/\b(?:incl(?:uding)?\.?|inc\.?)\s*gst\b/i.test(nearby) || /\bpaid\b/i.test(text)) return null;
        const values=row.t.filter((i) => Math.abs(end(i)-end(amount)) < tol && isNum(i.s));
        if (values.length !== 1) fail('the inclusive total is ambiguous');
        return num(values[0].s);
      }).filter((v) => v !== null);
      if (printedTotals.length !== 1) fail('a single GST-inclusive total could not be identified');
      let cur = null, lastY = hdr.y, pending = [], stopped = false;
      const lines=[];
      for (const row of rows.filter((r) => r.y < hdr.y-3)) {
        const text=row.t.map((i) => i.s).join(' ');
        if (/^(?:total\b|sub[\s-]*total\b|balance\b|receipt\b|payment\b|notes?\b|bank\b|bsb\b|account\b|the total price)/i.test(text)) {stopped=true;break;}
        const taxTokens=row.t.filter((i) => (isNum(i.s)||/^\$$/.test(i.s)) && Math.abs(end(i)-end(gst)) < tol);
        const amountTokens=row.t.filter((i) => (isNum(i.s)||/^\$$/.test(i.s)) && Math.abs(end(i)-end(amount)) < tol);
        const d=row.t.filter((i) => i.x >= desc.x-2 && end(i) < gst.x-tol).map((i) => i.s).join(' ').trim();
        if (taxTokens.length || amountTokens.length) {
          const tax=readMoney(taxTokens,'GST'), gross=readMoney(amountTokens,'Amount');
          if (tax === null || gross === null) fail('each charge needs both a GST and an Amount value');
          if (tax < 0 || gross < tax) fail('the printed GST does not fit the charge amount');
          const description=[...pending,d].filter(Boolean).join(' ');
          if (!description) fail('a charge has no description');
          const net=r2(gross-tax);
          if (tax && !cents(r2(net*0.1),tax)) fail('the printed GST is not a supported 10% charge');
          cur={...mk(description,1,net,'EA'),amount:net,gstAmount:tax,grossAmount:gross,tax:tax===0?'No GST Applied':'GST Applied',check:'check'};
          lines.push(cur);pending=[];lastY=row.y;
        } else if (d) {
          if (cur && lastY-row.y < 24) {cur.description+=' '+d;lastY=row.y;} else pending.push(d);
        }
      }
      if (pending.length || !lines.length || !stopped) fail('the charge table is incomplete');
      const sum=(key) => r2(lines.reduce((total,line) => total+line[key],0));
      if (!cents(sum('grossAmount'),printedTotals[0])) fail('the charges do not reconcile to the inclusive total');
      const totalGst=rows.map((row) => row.t.map((i) => i.s).join(' ')).filter((text) => /total price includes gst\s*:/i.test(text));
      for (const text of totalGst) {
        const match=text.match(/total price includes gst\s*:\s*(\$?[\d,]+\.\d{2})\s*$/i);
        if (!match || !cents(num(match[1]),sum('gstAmount'))) fail('the printed total GST does not match the charge GST');
      }
      out.push(...lines);
      log('Read Description / GST / Amount charges as quantity 1. Subtracted the printed GST from each inclusive amount; kept $0 GST charges unchanged. Excluded receipts, payments and balances. Check the lump-sum lines and tax choices.');
    }
    return out.length ? out : null;
  }

  // Service invoices may print only Description / Amount, with no quantity/rate.
  // Each charge becomes one lump-sum line and is marked for review.
  function parseAmountTable(all) {
    const out = [];
    for (const pg of [...new Set(all.map((i) => i.page))]) {
      const rows = [];
      all.filter((i) => i.page === pg).sort((a, b) => b.y - a.y || a.x - b.x).forEach((i) => {
        const row = rows.find((r) => Math.abs(r.y - i.y) < 3);
        if (row) row.t.push(i); else rows.push({ y: i.y, t: [i] });
      });
      rows.forEach((r) => r.t.sort((a, b) => a.x - b.x));
      const hdr = rows.find((r) => r.t.some((i) => /^(item\s+|product\s+)?description$/i.test(i.s)) &&
        r.t.some((i) => /^amount$/i.test(i.s)) && !r.t.some((i) => /^(qty|quantity|unit\s*(price|rate)|rate|price)$/i.test(i.s)));
      if (!hdr) continue;
      if (all.some((i) => i.page === pg && Math.abs(i.y - hdr.y) < 12 &&
        /^(qty|quantity|total\s+quantity|unit\s*(price|rate|cost)|rate|price|cost)$/i.test(i.s))) continue;
      const amount = hdr.t.find((i) => /^amount$/i.test(i.s));
      const desc = hdr.t.find((i) => /description$/i.test(i.s));
      const code = hdr.t.find((i) => /^(code|tax|gst)$/i.test(i.s) && i.x > amount.x);
      if (desc.x >= amount.x) continue;
      let pending = [], cur = null, lastY = hdr.y;
      for (const row of rows.filter((r) => r.y < hdr.y - 3)) {
        const text = row.t.map((i) => i.s).join(' ');
        if (/^(gst[\s:.,]|tax[\s:]|sub[\s-]*total|total\b|balance\b|amount applied|please\s+eft|bank\b|bsb\b|account\b)/i.test(text)) break;
        const values = row.t.filter((i) => i.x >= amount.x - 70 && (!code || i.x < code.x - 8) && isNum(i.s));
        if (values.length > 1) throw new Error('Multiple amounts were read in a service-invoice row. Check the PDF before continuing.');
        const d = row.t.filter((i) => i.x < (values[0] ? values[0].x - 4 : amount.x - 70)).map((i) => i.s).join(' ').trim();
        if (values.length) {
          const description = [...pending, d].filter(Boolean).join(' ');
          if (!description) throw new Error('A service-invoice amount has no description. Check the PDF before continuing.');
          const it = mk(description, 1, num(values[0].s), 'EA');
          it.amount = it.unitCost; it.check = 'check';
          out.push(it); cur = it; pending = []; lastY = row.y;
        } else if (d) {
          if (cur && lastY - row.y < 22) { cur.description += ' ' + d; lastY = row.y; }
          else pending.push(d);
        }
      }
      if (pending.length) throw new Error('A service-invoice description has no readable amount. Check the PDF before continuing.');
    }
    return out.length ? out : null;
  }

  // Delivery invoices with stacked Total Quantity / Pricing Unit headings.
  // Items and the cut list below Product Description are not the priced quantity.
  function parseDeliveryTable(all) {
    const out = [];
    let recognised = false;
    const wOf = (i) => i.w || i.s.length * 5;
    const centre = (i) => i.x + wOf(i) / 2;
    const fail = () => { throw new Error('Could not read the delivery invoice item quantities and prices unambiguously. Check the PDF or paste the item lines manually.'); };
    for (const pg of [...new Set(all.map((i) => i.page))]) {
      const its = all.filter((i) => i.page === pg);
      const desc = its.find((i) => /^product\s+description$/i.test(i.s));
      if (!desc) continue;
      const band = its.filter((i) => Math.abs(i.y - desc.y) < 12);
      const find = (re) => band.find((i) => re.test(i.s));
      const qty = find(/^(total\s+)?quantity$/i), unit = find(/^pricing(\s+unit)?$/i);
      const rate = find(/^rate$/i), items = find(/^items$/i), delivery = find(/^delivery(\s+unit)?$/i);
      const total = band.filter((i) => /^total$/i.test(i.s) && rate && i.x > rate.x).sort((a, b) => b.x - a.x)[0];
      if (!qty || !unit || !rate || !items || !delivery || !total) continue;
      if (!(delivery.x < desc.x && desc.x < items.x && items.x < qty.x && qty.x < unit.x && unit.x < rate.x && rate.x < total.x)) continue;
      recognised = true;
      const top = Math.min(...[desc, qty, unit, rate, items, delivery, total].map((i) => i.y)) - 3;
      const stops = its.filter((i) => i.y < top && /^(sub[\s-]*total|invoice\s+total|gst\b|please refer to terms|discount adjustment)/i.test(i.s));
      const bottom = stops.length ? Math.max(...stops.map((i) => i.y)) + 3 : -Infinity;
      const rows = [];
      its.filter((i) => i.y < top && i.y > bottom).sort((a, b) => b.y - a.y || a.x - b.x).forEach((i) => {
        const row = rows.find((r) => Math.abs(r.y - i.y) < 3);
        if (row) row.t.push(i); else rows.push({ y: i.y, t: [i] });
      });
      const qtyLeft = (centre(items) + centre(qty)) / 2;
      const unitLeft = (centre(qty) + centre(unit)) / 2;
      const rateLeft = (centre(unit) + centre(rate)) / 2;
      const totalLeft = (centre(rate) + centre(total)) / 2;
      const descLeft = (centre(delivery) + desc.x) / 2;
      const inBand = (i, left, right) => centre(i) >= left && centre(i) < right;
      let pending = [], anchored = false;
      for (const row of rows) {
        row.t.sort((a, b) => a.x - b.x);
        const numberIn = (left, right) => {
          const values = row.t.filter((i) => inBand(i, left, right) && isNum(i.s));
          if (values.length > 1) fail();
          return values.length ? num(values[0].s) : NaN;
        };
        const q = numberIn(qtyLeft, unitLeft), price = numberIn(rateLeft, totalLeft), amount = numberIn(totalLeft, Infinity);
        const priced = !isNaN(q) || !isNaN(price) || !isNaN(amount);
        const counted = row.t.some((i) => inBand(i, items.x - 8, qtyLeft) && isNum(i.s));
        const description = row.t.filter((i) => i.x >= descLeft && i.x < items.x - 4 &&
          (!priced || (!isNum(i.s) && !isUom(i.s) &&
            !(pending.length && /^\d+(\.\d+)?\/\d+(\.\d+)?$/.test(i.s))))).map((i) => i.s).join(' ').trim();
        if (!priced) {
          if (description) {
            if (counted) {
              if (anchored) fail();
              pending = [description]; anchored = true; // start the product, excluding preceding delivery-location text
            } else pending.push(description);
          }
          continue;
        }
        if ([q, price, amount].some(isNaN)) fail();
        if (counted && description) {
          if (anchored) fail();
          pending = [];
        }
        const text = [...pending, description].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        pending = []; anchored = false;
        if (!q && !amount && !text) continue;
        if (!text) fail();
        const measure = row.t.filter((i) => inBand(i, unitLeft, rateLeft) && !isNum(i.s)).map((i) => i.s).join(' ');
        const it = mk(text, q, price, measure);
        it.amount = amount;
        it.check = near(q * price, amount) ? 'ok' : 'check';
        out.push(it);
      }
      if (pending.length) fail();
    }
    if (recognised && !out.length) fail();
    return out.length ? out : null;
  }

  // Lysaght-style quotes: "Line | Description | Qty | Length | ... | Sales Qty | RRP | Discount | Unit Pr | Line Amount"
  // Each item is a block; its price row holds Sales Qty, Unit Pr (e.g. 104.76LM) and Line Amount.
  // The Qty/Length columns are a cut list, so they're ignored.
  function parseLineBlocks(all) {
    const out = [];
    const pages = [...new Set(all.map((i) => i.page))];
    for (const pg of pages) {
      const its = all.filter((i) => i.page === pg);
      const sameY = (a, b) => Math.abs(a.y - b.y) < 2.5;
      const hLine = its.find((i) => /^line$/i.test(i.s) &&
        its.some((j) => sameY(i, j) && /^unit/i.test(j.s)) && its.some((j) => sameY(i, j) && /^amount$/i.test(j.s)));
      if (!hLine) continue;
      const hdr = its.filter((j) => sameY(j, hLine)).sort((a, b) => a.x - b.x);
      const hUnit = hdr.find((j) => /^unit/i.test(j.s));
      const hAmt = hdr.filter((j) => /^amount$/i.test(j.s)).pop();
      const hSales = hdr.find((j, k) => /^sales$/i.test(j.s) && hdr[k + 1] && /^qty$/i.test(hdr[k + 1].s));
      const rows = [];
      its.filter((i) => i.y < hLine.y - 2).sort((a, b) => b.y - a.y || a.x - b.x).forEach((i) => {
        const r = rows.find((r) => Math.abs(r.y - i.y) < 2.5);
        if (r) r.t.push(i); else rows.push({ y: i.y, t: [i] });
      });
      rows.forEach((r) => r.t.sort((a, b) => a.x - b.x));
      const txt = (r) => r.t.map((i) => i.s).join(' ');
      const isAnchor = (r) => r.t.length > 1 && /^\d{1,3}$/.test(r.t[0].s) && Math.abs(r.t[0].x - hLine.x) < 12 &&
        /^[A-Z0-9][A-Z0-9.\-\/]{2,}$/i.test(r.t[1].s);
      const isStop = (r) => /^(cutting|freight|gst|total|sub\s*total)/i.test(txt(r));
      let cur = null;
      const blocks = [];
      for (const r of rows) {
        if (isAnchor(r)) { cur = { anchor: r, rows: [r] }; blocks.push(cur); continue; }
        if (isStop(r)) { cur = null; continue; }
        if (cur) cur.rows.push(r);
      }
      for (const b of blocks) {
        let unit = NaN, uom = '', amount = NaN, qty = NaN;
        for (const r of b.rows) {
          const u = r.t.find((i) => Math.abs(i.x - hUnit.x) < 30 && /^-?[\d,]*\.?\d+[A-Za-z]{0,4}$/.test(i.s) && /\d/.test(i.s));
          const a = r.t.filter((i) => i.x >= hAmt.x - 70 && isNum(i.s)).pop();
          if (u && a) {
            const m = u.s.match(/^(-?[\d,]*\.?\d+)([A-Za-z]*)$/);
            unit = num(m[1]); uom = m[2] || '';
            amount = num(a.s);
            if (hSales) {
              const q = r.t.find((i) => Math.abs(i.x - hSales.x) < 30 && isNum(i.s));
              if (q) qty = num(q.s);
            }
            break;
          }
        }
        if (isNaN(amount)) continue;
        if (isNaN(qty) && unit) qty = +(amount / unit).toFixed(3);
        if (isNaN(unit) && qty) unit = +(amount / qty).toFixed(4);
        // description: product code + the "Comments:" text (without the delivery date)
        const code = b.anchor.t[1].s;
        const comment = [];
        let on = false;
        for (const r of b.rows) {
          for (const i of r.t) {
            if (/^comments:?$/i.test(i.s)) { on = true; continue; }
            if (on && /^dlvy$/i.test(i.s)) { on = false; break; }
            if (on) comment.push(i.s);
          }
          if (!on && comment.length) break;
        }
        const rest = b.anchor.t.slice(2).map((i) => i.s).join(' ');
        const d = (code + ' - ' + (comment.length ? comment.join(' ') : rest)).replace(/\s+/g, ' ').trim();
        const it = mk(d, qty, unit, uom);
        it.amount = amount;
        it.check = near(qty * unit, amount) ? 'ok' : 'check';
        out.push(it);
      }
      // extra charges with a value (freight, cutting)
      rows.filter((r) => /^(freight|cutting)/i.test(r.t[0].s)).forEach((r) => {
        const n = r.t.filter((i) => isNum(i.s)).pop();
        if (!n || !num(n.s)) return;
        const d = r.t.filter((i) => !isNum(i.s)).map((i) => i.s).join(' ');
        const it = mk(d.charAt(0) + d.slice(1).toLowerCase(), 1, num(n.s), 'EA');
        it.amount = num(n.s);
        out.push(it);
      });
    }
    return out.length ? out : null;
  }

  // Uses the column headings (Qty / Description / Unit Rate / Amount) so wrapped
  // descriptions stay with the right line. Works for Knotwood quotes and invoices.
  function parseColumnar(all) {
    const find = (re) => all.find((i) => re.test(i.s));
    const hQty = find(/^(qty|quantity)$/i);
    const hDesc = find(/^(description|item description|details)$/i);
    const hAmt = find(/^(amount|total|line total|ext\.? ?price|value)(\s*(aud|\(?ex\.?.*|\(?inc\.?.*))?$/i);
    const hRate = find(/^(unit\s*rate|rate|unit\s*price|price|unit\s*cost)$/i);
    if (!hQty || !hDesc || !hAmt) return null;
    const numMinX = hRate ? hRate.x - 40 : hDesc.x + 120;
    const out = [];
    const pages = [...new Set(all.map((i) => i.page))];
    for (const pg of pages) {
      if (pg < hQty.page) continue;
      const its = all.filter((i) => i.page === pg);
      const topY = pg === hQty.page ? hQty.y - 2 : Infinity;
      const stops = its.filter((i) => i.y < topY &&
        /^(sub\s*-?total|note:|notes|terms|delivery address|\*+\s*discount)/i.test(i.s)).map((i) => i.y);
      const botY = stops.length ? Math.max(...stops) + 2 : -Infinity;
      const band = its.filter((i) => i.y < topY && i.y > botY);
      const anchors = band.filter((i) => isNum(i.s) && Math.abs(i.x - hQty.x) < 25)
        .map((a) => ({ a, parts: [] }));
      if (!anchors.length) continue;
      band.forEach((i) => {
        if (anchors.some((r) => r.a === i)) return;
        let best = anchors[0];
        anchors.forEach((r) => { if (Math.abs(r.a.y - i.y) < Math.abs(best.a.y - i.y)) best = r; });
        if (Math.abs(best.a.y - i.y) < 24) best.parts.push(i);
      });
      anchors.forEach(({ a, parts }) => {
        const nums = parts.filter((i) => i.x >= numMinX && isNum(i.s)).sort((p, q) => p.x - q.x);
        const text = parts.filter((i) => !nums.includes(i) && !/^\d+(\.\d+)?%$/.test(i.s));
        const left = text.filter((i) => i.x < hDesc.x - 5).sort((p, q) => p.x - q.x);
        const desc = text.filter((i) => i.x >= hDesc.x - 5).sort((p, q) => (q.y - p.y) || (p.x - q.x));
        const qty = num(a.s);
        const amount = nums.length ? num(nums[nums.length - 1].s) : NaN;
        let rate = nums.length >= 2 ? num(nums[nums.length - 2].s) : NaN;
        if (isNaN(rate) && !isNaN(amount) && qty) rate = +(amount / qty).toFixed(4);
        const d = [...left, ...desc].map((i) => i.s).join(' ').replace(/\s+/g, ' ');
        const it = mk(d, qty, rate, '');
        it.amount = amount;
        it.check = near(qty * rate, amount) ? 'ok' : 'check';
        out.push(it);
      });
    }
    return out.length ? out.filter((i) => i.description && !isNaN(i.unitCost)) : null;
  }

  // General table quotes (e.g. Baker Packaging): one heading row with Qty / Price / Total columns
  // and one row per item. Each piece of text is put in the column whose heading sits above it.
  function parseTable(all) {
    const RE = {
      qty: /^(qty|quantity)(\s+(ordered|ord\.?|req(uired)?|supplied|shipped))?$/i,
      price: /^(unit\s*(price|rate|cost|pr\.?)|price|rate|each)(\s*\$)?(\s*\(?(ex|inc).*)?$/i,
      unit: /^(unit|uom|units|measure|u\/m)$/i,
      desc: /^(.*\/\s*)?(item\s*|product\s*|part\s*)?description$|^(ref(?:erence)?\s*(no\.?|number|#)\s+part\s+description|details|product)$/i,
      tax: /^(tax|gst|tax\s*code)$/i,
      code: /^(stock\s*code|item\s*code|product\s*code|part\s*(no\.?|number|#)|ref(?:erence)?\s*(no\.?|number|#)|code|sku|item)$/i,
      amount: /^((amount|total|line\s*total|ext\.?\s*(price|total)?|extended(\s*price)?|value|net|nett)(\s.*)?|\$|aud|\$\s*aud)$/i,
    };
    const stopRe = /^(sub\s*-?total|ex\.?\s*tax|total|tax:?|notes?:?|terms|payment|accepted|no\.?\s*of\s*items|sales order totals|prop:|tech:|account|bank)/i;
    const out = [];
    const pages = [...new Set(all.map((i) => i.page))];
    for (const pg of pages) {
      const rows = [];
      all.filter((i) => i.page === pg).sort((a, b) => b.y - a.y || a.x - b.x).forEach((i) => {
        const r = rows.find((r) => Math.abs(r.y - i.y) < 3);
        if (r) r.t.push(i); else rows.push({ y: i.y, t: [i] });
      });
      rows.forEach((r) => r.t.sort((a, b) => a.x - b.x));
      const hdr = rows.find((r) => r.t.some((i) => RE.qty.test(i.s)) &&
        r.t.some((i) => RE.amount.test(i.s) && !RE.price.test(i.s)));
      if (!hdr) continue;
      const cols = {};
      hdr.t.forEach((i) => {
        for (const k of ['qty', 'price', 'unit', 'desc', 'code', 'tax']) {
          if (!cols[k] && RE[k].test(i.s)) { cols[k] = i; return; }
        }
        if (RE.amount.test(i.s)) cols.amount = i;          // right-most "total" heading wins
      });
      if (!cols.amount) continue;
      let dataTop = hdr.y - 2;
      // Some quotes stack Unit / Price, Sub- / Total and TOTAL / (Excluding /
      // GST). Keep subtotal and freight separate from the final ex-GST total.
      const freight = hdr.t.find((i) => /^freight$/i.test(i.s));
      const headerBand = rows.filter((r) => Math.abs(r.y - hdr.y) < 12).flatMap((r) => r.t);
      const finalTotal = freight && headerBand.find((i) => /^total$/i.test(i.s) && i.x > freight.x);
      const excluding = finalTotal && headerBand.find((i) => /^\(?excluding$/i.test(i.s) && Math.abs(i.x - finalTotal.x) < 12);
      const gst = finalTotal && headerBand.find((i) => /^gst\)?$/i.test(i.s) && Math.abs(i.x - finalTotal.x) < 12);
      const freightTable = !!(freight && finalTotal && excluding && gst && cols.qty && cols.price &&
        cols.price.x < cols.amount.x && cols.amount.x < freight.x);
      if (freightTable) {
        cols.subtotal = cols.amount; cols.freight = freight; cols.amount = finalTotal;
        // Quantity and its UOM share one printed column (e.g. "20 EA").
        if (!cols.unit) cols.unit = { x: (cols.qty.x + (cols.qty.w || 0) + cols.price.x) / 2 - 6, w: 12 };
        dataTop = Math.min(hdr.y, finalTotal.y, excluding.y, gst.y) - 2;
      }
      const wOf = (i) => i.w || i.s.length * 5;
      // Some invoices label Quantity / Price / Amount but leave the wide
      // description column unlabelled. Give that left-hand area its own column
      // so dimensions, panel counts and numeric reference lists stay as text.
      if (!cols.desc && !cols.code) {
        const numericLeft = Math.min(...['qty', 'price', 'amount'].filter((k) => cols[k]).map((k) => cols[k].x));
        const leftText = rows.filter((r) => r.y < hdr.y - 2).flatMap((r) => r.t)
          .filter((i) => !isNum(i.s) && i.x + wOf(i) < numericLeft - 24);
        if (leftText.length) {
          const left = Math.min(...leftText.map((i) => i.x));
          if (numericLeft - left > 100) cols.desc = { x: left, w: numericLeft - left - 24 };
        }
      }
      const heads = Object.entries(cols).map(([k, h]) => ({ k, a: h.x, b: h.x + wOf(h) }));
      const NUMCOL = { qty: 1, price: 1, amount: 1, subtotal: 1, freight: 1 };
      const colOf = (i) => {
        const c = i.x + wOf(i) / 2;
        const numeric = isNum(i.s);
        let best = null, bd = Infinity;
        heads.forEach((h) => {
          if (!numeric && NUMCOL[h.k]) return;           // words never go in number columns
          const d = c < h.a ? h.a - c : c > h.b ? c - h.b : 0;
          if (d < bd) { bd = d; best = h.k; }
        });
        return best || 'desc';
      };
      let cur = null, lastY = hdr.y, pending = [];
      const appendPending = () => {
        if (cur && pending.length) cur.description += ' ' + pending.join(' ');
        pending = [];
      };
      for (const r of rows.filter((r) => r.y < dataTop)) {
        const f = {};
        r.t.forEach((i) => { const k = colOf(i); (f[k] = f[k] || []).push(i.s); });
        const get = (k) => (f[k] || []).join(' ').replace(/\s+/g, ' ').trim();
        const getNumber = (k) => {
          // Never join separate numeric cells: reference 32790 + qty 3.0
          // would otherwise become 327903 when num() removes whitespace.
          if ((f[k] || []).filter(isNum).length > 1) {
            throw new Error(`Multiple numbers were read in the PDF ${k} column. Check the layout or paste the item lines manually.`);
          }
          return num(get(k));
        };
        const qty = getNumber('qty'), amount = getNumber('amount');
        if (r.t.some((i) => stopRe.test(i.s)) && isNaN(qty)) break;   // reached the totals
        if (freightTable && ['qty', 'price', 'subtotal', 'freight', 'amount'].some((k) => (f[k] || []).length) &&
            (!Number.isFinite(qty) || !Number.isFinite(amount))) {
          throw new Error('The PDF freight table has a missing item quantity or total. Check the item columns before continuing.');
        }
        if (!isNaN(qty) && !isNaN(amount)) {
          if (!qty && !amount) continue;                 // empty "0  0" filler rows
          let price = getNumber('price');
          if (freightTable && !Number.isFinite(price)) throw new Error('The PDF freight table has a missing unit price. Check the item columns before continuing.');
          let q = qty;
          const inline = [get('code'), get('desc')].filter(Boolean).join(' ');
          // A price can be centred vertically in a multiline description.
          // Collect its leading paragraphs, and retain trailing paragraphs up
          // to the next row whose description and prices share a baseline.
          let d;
          if (inline) {
            if (cur) { appendPending(); d = inline; }
            else { d = [...pending, inline].join(' '); pending = []; }
          } else {
            d = pending.join(' ') || r.t.map((i) => i.s).join(' ');
            pending = [];
          }
          if (isNaN(price)) {
            const each = qty ? amount / qty : amount;
            if (qty && Math.abs(each * 100 - Math.round(each * 100)) < 1e-6) price = r2(each);
            else { price = amount; if (qty && qty !== 1) d = `${qty} x ${d}`; q = 1; }   // lump-sum line
          }
          const subtotal = freightTable ? getNumber('subtotal') : amount;
          const freightAmount = freightTable ? getNumber('freight') : 0;
          if (freightTable && (!Number.isFinite(subtotal) || !Number.isFinite(freightAmount) || !cents(r2(subtotal + freightAmount), amount))) {
            throw new Error('Could not reconcile the PDF subtotal, freight and ex-GST total. Check the item columns before continuing.');
          }
          const it = mk(d, q, price, get('unit'));
          it.amount = subtotal;
          it.check = near(q * price, subtotal) ? 'ok' : 'check';
          out.push(it);
          if (freightAmount) {
            const charge = mk('FREIGHT-' + (get('code') || out.length) + ' Freight for ' + d, 1, freightAmount, 'EA');
            charge.amount = freightAmount;
            out.push(charge);
          }
          cur = it; lastY = r.y;
        } else if (!isNaN(amount)) {
          break;                                          // a total with no item = end of table
        } else if (get('desc') && !get('qty')) {
          if (cur && !pending.length && lastY - r.y < 22) {
            cur.description += ' ' + get('desc');         // close wrapped line
            lastY = r.y;
          } else pending.push(get('desc'));               // leading/trailing paragraph
        }
      }
      appendPending();
    }
    return out.length ? out : null;
  }

  async function pdfToLines(file) {
    const pdfjsLib = await loadPdfJs();
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const out = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const tc = await (await pdf.getPage(p)).getTextContent();
      const rows = {};
      tc.items.forEach((it) => {
        if (!it.str.trim()) return;
        const y = Math.round(it.transform[5] / 3) * 3;
        (rows[y] = rows[y] || []).push({ x: it.transform[4], s: it.str.trim() });
      });
      Object.keys(rows).map(Number).sort((a, b) => b - a)
        .forEach((y) => out.push(rows[y].sort((a, b) => a.x - b.x).map((r) => r.s).join(' ')));
    }
    return out;
  }

  function parseKingsBayReceipt(all,taxTreatment=null) {
    const clean=s=>String(s).replace(/\s+/g,' ').trim();
    const rowsOf=items=>{const rows=[];for(const i of [...items].sort((a,b)=>b.y-a.y||a.x-b.x)){const row=rows.find(r=>Math.abs(r.y-i.y)<2.5);if(row)row.t.push(i);else rows.push({y:i.y,t:[i]});}rows.forEach(r=>r.t.sort((a,b)=>a.x-b.x));return rows;};
    const text=row=>clean(row.t.map(i=>i.s).join(' ')),leftRows=rowsOf(all.filter(i=>i.x<250));
    if(!leftRows.some(r=>/^(?:Kings Bay Apartments|SUB5 PTY LTD)$/i.test(text(r)))&&!all.some(i=>/info@kingsbayapartments\.com/i.test(i.s)))return null;
    const fail=why=>{throw Error('Could not read the Kings Bay trust receipt: '+why+'. Review the receipt before adding lines.');};
    const one=(a,label)=>{if(a.length!==1)fail(label+' is missing or duplicated');return a[0];};
    if(new Set(all.map(i=>i.page)).size!==1||all.some(i=>i.page!==1))fail('only a complete single-page receipt is supported');
    const rows=rowsOf(all),title=one(rows.filter(r=>/^TRUST ACCOUNT RECEIPT$/i.test(text(r))),'trust receipt title');
    const legal=one(leftRows.filter(r=>/^SUB5 PTY LTD$/i.test(text(r))),'supplier legal name');
    const trade=leftRows.filter(r=>/^Kings Bay Apartments$/i.test(text(r)));
    if(trade.length!==2||!trade.every(r=>r.y<legal.y&&r.y>legal.y-45)||title.y<=legal.y)fail('supplier trading-name layout is missing or ambiguous');
    const abn=one(leftRows.filter(r=>/^ABN:/i.test(text(r))),'supplier ABN');
    if(text(abn).replace(/\D/g,'')!=='46664824579')fail('supplier ABN changed');
    const rightSupplier=rowsOf(all.filter(i=>i.x>=275&&i.y<legal.y&&i.y>abn.y-25));
    one(rightSupplier.filter(r=>/^Licencee:\s*SUB5 PTY LTD$/i.test(text(r))),'supplier licencee');
    one(rightSupplier.filter(r=>/^Email:\s*info@kingsbayapartments\.com$/i.test(text(r))),'supplier email');
    const used=new Set();
    const dateRows=rowsOf(all.filter(i=>i.x<240)).filter(r=>/^Date:/i.test(text(r)));
    const dateRow=one(dateRows,'receipt date row'),dateMatch=text(dateRow).match(/^Date:\s*(\d{2})\s*\/\s*(\d{2})\s*\/\s*(\d{4})$/i);
    if(!dateMatch)fail('receipt date is invalid');
    const calendar=(d,m,y,label)=>{const date=new Date(Date.UTC(Number(y),Number(m)-1,Number(d)));if(date.getUTCFullYear()!==Number(y)||date.getUTCMonth()+1!==Number(m)||date.getUTCDate()!==Number(d))fail(label+' is invalid');return date;};
    calendar(dateMatch[1],dateMatch[2],dateMatch[3],'receipt date');const iso=dateMatch[3]+'-'+dateMatch[2]+'-'+dateMatch[1];
    const header=one(rows.filter(r=>Math.abs(r.y-dateRow.y)<2.5),'receipt number row');
    const numberItems=header.t.filter(i=>i.x>=250&&i.x<475),numberText=clean(numberItems.map(i=>i.s).join(' ')),numberMatch=numberText.match(/^Receipt\s+No:\s*(\d+)$/i);
    if(!numberMatch)fail('receipt number is missing or ambiguous');
    const receiptNumber=numberMatch[1];
    const original=header.t.filter(i=>i.x>=475);if(original.length!==1||!/^Original$/i.test(clean(original[0].s)))fail('original receipt marker is missing or ambiguous');
    header.t.forEach(i=>used.add(i));
    const detailRow=one(rows.filter(r=>r.t.some(i=>/^Detail:$/i.test(clean(i.s)))),'detail heading'),detailHead=one(detailRow.t.filter(i=>/^Detail:$/i.test(clean(i.s))),'detail label');
    const payRows=rowsOf(all.filter(i=>i.x>=420&&i.y<detailRow.y-3));
    const financial=payRows.filter(r=>/^(?:Cash|Cheque|Card|Direct|Total):/i.test(text(r))),labels=['Cash','Cheque','Card','Direct','Total'];
    if(financial.length!==5)fail('a payment allocation or total is missing, duplicated or unsupported');
    const moneyPattern=/^\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;
    const money=(s,label)=>{const value=String(s).replace(/\s/g,'');if(!moneyPattern.test(value))fail(label+' must be a nonnegative printed cent amount');const amount=num(value);if(!(amount>=0&&amount<=1e8))fail(label+' is outside the supported range');return Math.round(amount*100);};
    const payment=[];
    for(let n=0;n<labels.length;n++){
      const row=financial[n],match=text(row).match(/^(Cash|Cheque|Card|Direct|Total):\s*(.+)$/i);
      if(!match||match[1].toLowerCase()!==labels[n].toLowerCase())fail('the payment allocation order or labels changed');
      payment.push(money(match[2],labels[n]+' amount'));row.t.forEach(i=>used.add(i));
    }
    const total=payment[4];if(total<=0||payment.slice(0,4).reduce((s,n)=>s+n,0)!==total)fail('payment allocations do not match the printed total');
    if(!(abn.y>dateRow.y&&dateRow.y>detailRow.y&&detailRow.y>financial[0].y&&financial[0].y>financial[4].y))fail('receipt sections changed');
    const detailItems=all.filter(i=>i.y<dateRow.y-3&&i.y>financial[0].y+5),amountItems=detailItems.filter(i=>i.x>=475),amountText=clean(amountItems.map(i=>i.s).join(' '));
    if(!amountItems.length||Math.max(...amountItems.map(i=>i.y))-Math.min(...amountItems.map(i=>i.y))>2.5)fail('the receipt must contain exactly one paid detail amount');
    const detailAmount=money(amountText,'detail amount');
    if(detailAmount!==total)fail('the detail amount does not match payments and printed total');
    if(detailItems.filter(i=>i.x<80).length!==1||detailHead.x>=80)fail('an unsupported detail row or section needs review');
    const detail=clean(detailItems.filter(i=>i.x>=80&&i.x<475).sort((a,b)=>b.y-a.y||a.x-b.x).map(i=>i.s).join(' '));
    const stay=detail.match(/^Deposit\s*\/\s*Accommodation\s*\(([^()#]+?)\s+#(\d+)\s+(\d{2})\s*\/\s*(\d{2})\s*\/\s*(\d{4})\s+To\s+(\d{2})\s*\/\s*(\d{2})\s*\/\s*(\d{4})\s*\)$/i);
    if(!stay)fail('accommodation detail, booking reference or stay dates are incomplete or ambiguous');
    const stayStart=calendar(stay[3],stay[4],stay[5],'stay start date'),stayEnd=calendar(stay[6],stay[7],stay[8],'stay end date');
    if(stayStart.getTime()>=stayEnd.getTime())fail('the stay dates are reversed or empty');
    detailItems.forEach(i=>used.add(i));
    const contextRows=rowsOf(all.filter(i=>i.x<420&&i.y<financial[0].y+3&&i.y>financial[4].y-3)),context=new Map(),contextLabels=['Received From','Property','Received On Behalf Of','Comments'];
    if(contextRows.length!==4)fail('payer or property context has an unsupported row');
    for(let n=0;n<contextLabels.length;n++){
      const row=contextRows[n],match=text(row).match(/^(Received From|Property|Received On Behalf Of|Comments):\s*(.*)$/i);
      if(!match||match[1].toLowerCase()!==contextLabels[n].toLowerCase()||/\$/.test(match[2]))fail('payer or property context is incomplete or financial');
      context.set(contextLabels[n],match[2]);row.t.forEach(i=>used.add(i));
    }
    if(!context.get('Received From')||!context.get('Property'))fail('payer or property is missing');
    const processedRows=rows.filter(r=>/^Date Processed:/i.test(text(r))),processed=one(processedRows,'processed-date footer'),processedMatch=text(processed).match(/^Date Processed:\s*(\d{2})\/(\d{2})\/(\d{4})\s+\d{1,2}:\d{2}\s*(?:am|pm)\s+By\s+.+$/i);
    if(!processedMatch)fail('processed-date footer is incomplete');calendar(processedMatch[1],processedMatch[2],processedMatch[3],'processed date');processed.t.forEach(i=>used.add(i));
    const signature=one(rows.filter(r=>r.y<financial[4].y-3&&r.y>processed.y+3),'signature footer');
    if(!/^Signed:\s*Received With Thanks & Without Prejudice$/i.test(text(signature)))fail('signature footer has an unsupported section');signature.t.forEach(i=>used.add(i));
    if(all.some(i=>i.y<dateRow.y+3&&!used.has(i)))fail('an unassigned receipt or financial token needs review');
    if(all.some(i=>(/\$/.test(i.s)||/^[+-]?\(?\d[\d,]*\.\d+\)?$/.test(clean(i.s)))&&!used.has(i)))fail('an unassigned financial amount needs review');
    if(rows.some(row=>/\b(?:GST|VAT|tax|currency|AUD|USD|NZD|EUR|GBP|CAD|SGD|JPY|HKD)\b/i.test(text(row))))fail('a printed tax or currency statement is outside this supported receipt layout');
    // A trust-account receipt and an ABN establish neither GST inclusion nor
    // exemption. The caller must supply a choice confirmed for this exact file.
    if(taxTreatment!=='gst-included'&&taxTreatment!=='no-gst'){
      const error=Error('Receipt '+receiptNumber+' has no printed GST statement. Confirm its tax treatment for this receipt before adding lines.');
      error.receiptTaxRequired={receiptNumber,grossAmount:total/100,supplier:'Kings Bay Apartments'};throw error;
    }
    const gross=total/100,net=taxTreatment==='gst-included'?r2(gross/1.1):gross,gstAmount=taxTreatment==='gst-included'?r2(gross-net):0;
    if(Math.round((net+gstAmount)*100)!==total||taxTreatment==='gst-included'&&!cents(r2(net*.1),gstAmount))fail('the chosen tax treatment cannot represent the paid total exactly');
    const choice=taxTreatment==='gst-included'?'GST included':'no GST',taxTreatmentNote='Trust account receipt '+receiptNumber+' has no printed GST statement. User confirmed '+choice+' for this receipt: $'+net.toFixed(2)+' ex GST + $'+gstAmount.toFixed(2)+' GST = $'+gross.toFixed(2)+' paid. Original receipt unchanged.';
    const description=detail+' - Received from: '+context.get('Received From')+' - Property: '+context.get('Property')+(context.get('Received On Behalf Of')?' - Received on behalf of: '+context.get('Received On Behalf Of'):'')+(context.get('Comments')?' - Comments: '+context.get('Comments'):'');
    const documentMetadata={supplier:'SUB5 Pty Ltd t/as Kings Bay Apartments',supplierLegalName:'SUB5 PTY LTD',tradingName:'Kings Bay Apartments',supplierAbn:'46664824579',receiptNumber,documentType:'Trust Account Receipt',date:iso,bookingReference:stay[2],stayStart:stay[5]+'-'+stay[4]+'-'+stay[3],stayEnd:stay[8]+'-'+stay[7]+'-'+stay[6]};
    log('Read Kings Bay trust receipt '+receiptNumber+': one paid accommodation/deposit lump sum; user-confirmed '+choice+', $'+net.toFixed(2)+' ex GST + $'+gstAmount.toFixed(2)+' GST = $'+gross.toFixed(2)+'. Payment allocations verified; booking and stay dates retained as context.');
    return [{...mk(description,1,net,'EA'),amount:net,gstAmount,grossAmount:gross,tax:taxTreatment==='gst-included'?'GST Applied':'No GST Applied',gstCalculated:true,taxEvidence:'user-confirmed',taxTreatment,sourceGrossAmount:gross,taxTreatmentNote,supplierRef:receiptNumber,documentMetadata,check:'check'}];
  }

  // ---------- MEASURE LABELS ----------
  function measureCandidates(value) {
    const source=String(value ?? '').replace(/\s+/g,' ').trim(),key=source.toLowerCase();
    // The supplier bills stock lengths as a count. Nexvia's confirmed label
    // is Each; neither the quoted quantity nor its unit price is converted.
    if(/^(?:lengths?|len|lth)$/.test(key))return ['Each','EA'];
    const aliases={
      ea:['Each','EA'],each:['Each','EA'],pc:['Each','Piece'],pcs:['Each','Pieces'],no:['Each','Number'],
      hr:['Hours','Hour','Hrs','HR'],hrs:['Hours','Hour','Hrs','HR'],hour:['Hours','Hour','Hrs','HR'],hours:['Hours','Hour','Hrs','HR'],
      lm:['LM','Lineal','Linear','Lineal Metre','Linear Metre','Lineal Metres','Linear Metres','Metre','Metres','Meter','Meters'],
      m:['M','Metre','Metres','Meter','Meters','Lineal','Linear','Lineal Metre','Linear Metre','Lineal Metres','Linear Metres'],
      m2:['M2','M²','SQM','Square Metre','Square Metres','Square Meter','Square Meters'],sqm:['M2','M²','SQM','Square Metre','Square Metres','Square Meter','Square Meters'],
      kg:['Kg','Kilogram','Kilograms','Kilo'],sht:['Sheet','Sheets','Sht'],sheet:['Sheet','Sheets','Sht'],pk:['Pack','Packs','Pk'],
      set:['Set','Sets'],lot:['Lot','Lots'],roll:['Roll','Rolls'],box:['Box','Boxes'],
    };
    return [source,...(aliases[key]||[])].filter(Boolean);
  }
  function resolveMeasureLabel(value,labels=[]) {
    for(const candidate of measureCandidates(value)){
      const key=candidate.toLowerCase(),match=labels.find(label=>String(label).replace(/\s+/g,' ').trim().toLowerCase()===key);
      if(match)return match;
    }
    return '';
  }
  function measureSelectionMatches(expected,actual) {
    return !!String(actual ?? '').trim()&&!!resolveMeasureLabel(expected,[actual]);
  }

  // ---------- NEXVIA GRID ----------
  function findHeader(text) {
    const cands = [...document.querySelectorAll('th, [role=columnheader], .tabulator-col, td, div, span')]
      .filter((e) => e.offsetParent && !(panel && panel.contains(e)) &&
        e.textContent.trim().toLowerCase().startsWith(text.toLowerCase()) &&
        e.textContent.trim().length < text.length + 15);
    const exact = cands.filter((e) => e.textContent.trim().toLowerCase() === text.toLowerCase());
    const pool = exact.length ? exact : cands;
    pool.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    const el = pool[0];
    return el ? (el.closest('th, [role=columnheader], .tabulator-col, td') || el) : null;
  }

  function gridRoot() {
    let el = findHeader(CFG.cols.description);
    while (el && !el.textContent.includes(CFG.addRowText)) el = el.parentElement;
    return el;
  }

  function getRows() {
    const root = gridRoot();
    if (!root) return [];
    for (const s of ['tbody tr', '.tabulator-row', '[role=row]']) {
      const r = [...root.querySelectorAll(s)].filter((row) =>
        row.offsetParent && !row.textContent.includes(CFG.addRowText) &&
        !row.querySelector('th') && row.children.length > 5);
      if (r.length) return r;
    }
    return [];
  }

  function cellIn(row, headerText) {
    const cells=[...row.querySelectorAll('td, .tabulator-cell, [role=gridcell]')];
    const grid=typeof kGrid==='function'?kGrid(row):null;
    const column=grid&&gridColumn(grid,headerText);
    if(column){
      // Resolve by the grid's field metadata before viewport coordinates. Hidden
      // and off-screen columns may have zero-width bounding rectangles.
      const direct=cells.filter(c=>c.getAttribute?.('data-field')===column.field);
      if(direct.length===1)return direct[0];
      const head=grid.thead&&(grid.thead[0]||grid.thead);
      const matches=head?[...head.querySelectorAll('th[data-field],[role=columnheader][data-field]')].filter(h=>h.getAttribute('data-field')===column.field):[];
      if(matches.length===1){
        const header=matches[0],siblings=[...(header.parentElement?.children||[])];
        if(siblings.length===cells.length&&siblings.every(h=>!h.colSpan||h.colSpan===1)){
          const index=siblings.indexOf(header);if(index>=0)return cells[index];
        }
      }
    }
    const h=findHeader(headerText);if(!h)return null;
    // Reading grid values must not move the user's viewport.
    const hr=h.getBoundingClientRect();if(hr.width<=0)return null;
    const x=hr.left+hr.width/2;
    return cells.find(c=>{const r=c.getBoundingClientRect();return r.right>r.left&&r.left<=x&&x<=r.right;})||null;
  }

  async function revealEditableColumn(row,headerText) {
    const grid=kGrid(row),column=grid&&gridColumn(grid,headerText);
    if(column?.hidden){
      if(typeof grid.showColumn!=='function')throw Error('Nexvia hides '+headerText+' and cannot reveal it for editing. No tax setting was assumed.');
      grid.showColumn(column.field);await sleep(100);
      log('Revealed Nexvia '+headerText+' column for editing.');
    }
  }

  function setNative(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.jQuery) window.jQuery(el).trigger('change');
  }

  function fire(el) {
    ['mousedown', 'mouseup', 'click'].forEach((ev) => el.dispatchEvent(new MouseEvent(ev, { bubbles: true })));
  }

  // Kendo UI widget (Nexvia grid uses these for numbers / dropdowns)
  function widgetIn(cell) {
    if (!window.jQuery) return null;
    for (const el of cell.querySelectorAll('[data-role]')) {
      const jq = window.jQuery(el);
      const data = jq.data();
      let direct;
      try { direct = window.kendo && typeof window.kendo.widgetInstance === 'function' && window.kendo.widgetInstance(jq); }
      catch (_) { /* A grid redraw can destroy the previous editor. */ }
      const w = [direct, ...Object.values(data || {})].find((item) => item && item.options &&
        /^(DropDownList|ComboBox|AutoComplete|MultiColumnComboBox|NumericTextBox)$/i.test(item.options.name || ''));
      if (w) return w;
    }
    return null;
  }

  const normalizedText = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  function dropdownDataItems(w) {
    const ds=w.dataSource,tf=w.options?.dataTextField,vf=w.options?.dataValueField;
    const out=[],visited=new Set(),identities=new Set();
    const read=(item,key)=>item&&key?(typeof item.get==='function'?item.get(key):item[key]):undefined;
    const walk=list=>{
      if(!list||typeof list==='string'||typeof list.length!=='number')return;
      for(const item of Array.from(list)){
        if(item==null||visited.has(item))continue;visited.add(item);
        const children=read(item,'items');
        if(children&&typeof children!=='string'&&typeof children.length==='number'){
          walk(children);continue;
        }
        const label=dropdownText(item,tf);if(!label)continue;
        const id=read(item,vf),key=id==null?null:JSON.stringify([String(id),normalizedText(label)]);
        if(key&&identities.has(key))continue;if(key)identities.add(key);
        out.push(item);
      }
    };
    // Use one current source, never a union of data/view/flatView. Kendo can
    // expose the same option as different objects without a dataValueField.
    // Distinct same-label options within the current source stay ambiguous.
    for(const name of ['view','flatView','data']){
      out.length=0;visited.clear();identities.clear();
      try{if(typeof ds?.[name]==='function')walk(ds[name]());}catch{}
      if(out.length)return out;
    }
    return out;
  }

  function dropdownText(item, field) {
    if (item == null) return '';
    const value = field && typeof item === 'object'
      ? (typeof item.get === 'function' ? item.get(field) : item[field])
      : (typeof item === 'object' ? '' : item);
    return value == null ? '' : String(value).trim();
  }

  // Search only lists belonging to this widget, including detached popups and
  // ARIA-controlled listboxes. Templates can show extra columns or clipped text.
  function dropdownOptions(w, match, text) {
    const t = normalizedText(text), tf = w.options?.dataTextField, vf = w.options?.dataValueField;
    const unwrap = (value) => value && (value[0] || value);
    const roots = new Set(), nodes = new Set();
    const addRoot = (value) => { const root = unwrap(value); if (root && root.querySelectorAll) roots.add(root); };
    [w.ul, w.list, w.popup?.element, w.listView?.element, w.listView?.content].forEach(addRoot);
    const sources = [unwrap(w.element), unwrap(w.wrapper)].filter(Boolean);
    for (const source of sources) {
      const controls = [source, ...(source.querySelectorAll?.('[aria-controls], [aria-owns]') || [])];
      for (const control of controls) {
        for (const attr of ['aria-controls', 'aria-owns']) {
          for (const id of (control.getAttribute?.(attr) || '').split(/\s+/).filter(Boolean)) {
            addRoot(document.getElementById?.(id));
          }
        }
      }
    }
    try { if (typeof w.items === 'function') Array.from(w.items() || []).forEach((node) => nodes.add(node)); }
    catch (_) { /* A custom listView can be between rendering passes. */ }
    const selector = '[role=option], li, tr[data-uid], tr.k-table-row';
    for (const root of roots) root.querySelectorAll(selector).forEach((node) => nodes.add(node));
    const candidates = [...new Set([...nodes].map((node) => node.closest?.(selector) || node))].filter(Boolean);
    const read = (item, field) => item == null || !field ? undefined : typeof item.get === 'function' ? item.get(field) : item[field];
    const info = candidates.map((node) => {
      let item;
      // Kendo renders grouped/virtual rows with an index into its flattened
      // view. This still works when a customised widget.items() is empty.
      try {
        const index = w.listView?.getElementIndex ? w.listView.getElementIndex(node) : node.getAttribute?.('data-offset-index');
        if (index != null && index !== '' && Number.isInteger(Number(index)) && Number(index) >= 0) {
          if (typeof w.listView?.dataItemByIndex === 'function') item = w.listView.dataItemByIndex(Number(index));
          else if (typeof w.dataSource?.flatView === 'function') item = w.dataSource.flatView()[Number(index)];
        }
      } catch (_) { /* The list may be refreshing while the popup opens. */ }
      try { if (!item && typeof w.dataItem === 'function' && window.jQuery) item = w.dataItem(window.jQuery(node)); }
      catch (_) { /* Some widget versions accept only numeric item indexes. */ }
      const uid = node.getAttribute?.('data-uid');
      if (!item && uid && typeof w.dataSource?.getByUid === 'function') item = w.dataSource.getByUid(uid);
      const expectedId = read(match, vf), itemId = read(item, vf);
      const hasId=value=>value!=null&&String(value).trim()!=='';
      const targetHasId=hasId(expectedId),itemHasId=hasId(itemId);
      const boundLabelMatches=item!=null&&normalizedText(dropdownText(item,tf))===t;
      const candidateUid=uid||item?.uid;
      const uidMatch=!!(match?.uid&&candidateUid===match.uid);
      // A same-label item with a different bound ID must never become eligible
      // through its label or UID. Prefer stable IDs over view-specific UIDs.
      let identityMatch;
      if(targetHasId&&itemHasId)identityMatch=String(itemId)===String(expectedId)&&boundLabelMatches;
      else if(targetHasId||match?.uid)identityMatch=uidMatch&&(!item||boundLabelMatches);
      else identityMatch=null;
      const labelMatch = [node.textContent, node.getAttribute?.('aria-label'), node.getAttribute?.('title')]
        .some((label) => label != null && normalizedText(label) === t);
      const visible = !node.getClientRects || node.getClientRects().length > 0;
      const disabled = node.getAttribute?.('aria-disabled') === 'true' ||
        node.getAttribute?.('role') === 'group' || node.classList?.contains('k-list-group-item') ||
        node.classList?.contains('k-disabled') || node.classList?.contains('k-state-disabled');
      return { node, item, visible, disabled, matches: identityMatch==null?labelMatch:identityMatch };
    });
    const matching = info.filter((entry) => entry.matches && entry.visible && !entry.disabled);
    // A template can expose both its option row and a nested option element.
    const unique = matching.filter((entry) => !matching.some((other) => other.node !== entry.node && other.node.contains?.(entry.node)));
    return { node: unique.length === 1 ? unique[0].node : null, info, roots: [...roots] };
  }

  function logDropdownDiagnostic(w, match, text, reason, controlLabel = 'Breakdown Type') {
    const diagnosticLabel=controlLabel==='Measure'?'Measure':'Breakdown';
    try {
      const found = dropdownOptions(w, match, text);
      const clip = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 220);
      const vf = w.options?.dataValueField;
      const valueOf = (item) => item == null || !vf ? undefined : typeof item.get === 'function' ? item.get(vf) : item[vf];
      log(diagnosticLabel+' dropdown diagnostic: ' + JSON.stringify({ version: '2.05', reason,
        wanted: clip(text), widget: w.options?.name, textField: w.options?.dataTextField, valueField: vf,
        target: { label: clip(dropdownText(match, w.options?.dataTextField)), id: clip(valueOf(match)), uid: clip(match?.uid) },
        roots: found.roots.slice(0, 8).map((root) => ({ tag: root.tagName, id: root.id, visible: !root.getClientRects || root.getClientRects().length > 0 })),
        optionCount: found.info.length,
        options: [...found.info].sort((a,b) => Number(b.matches)-Number(a.matches)).slice(0, 12).map((entry) => ({
          tag: entry.node.tagName, text: clip(entry.node.textContent), uid: clip(entry.node.getAttribute?.('data-uid')),
          boundLabel: clip(dropdownText(entry.item, w.options?.dataTextField)), id: clip(valueOf(entry.item)),
          visible: entry.visible, disabled: entry.disabled, matches: entry.matches,
        })),
      }));
    } catch (error) { log(diagnosticLabel+' dropdown diagnostic could not finish: ' + error.message); }
  }

  async function selectByText(w, text, exact = false, expectedId = null, controlLabel = 'Breakdown Type') {
    const diagnosticLabel=controlLabel==='Measure'?'Measure':'Breakdown';
    const t = normalizedText(text);
    if (exact && typeof w.open === 'function') {
      if (typeof w.focus === 'function') w.focus();
      w.open();
      await sleep(Math.max(100, CFG.stepDelay));
    }
    const ds = w.dataSource;
    if (!w.options || !ds || typeof ds.data !== 'function') return false;
    const tf = w.options.dataTextField;
    const textOf = (d) => normalizedText(dropdownText(d, tf));
    const find = () => {
      const data = dropdownDataItems(w).filter((d) => textOf(d));
      const matches = data.filter((d) => textOf(d) === t && (expectedId==null || String(typeof d.get==='function'?d.get(w.options.dataValueField):d[w.options.dataValueField])===String(expectedId)));
      if (exact) return matches.length === 1 ? matches[0] : null;
      return matches[0] || data.find((d) => textOf(d).includes(t));
    };
    let match = find();
    if (!match && w.search) {              // server-filtered lists
      w.search(String(text));
      for (let i = 0; i < 25 && !match; i++) {
        await sleep(200);
        match = find();
      }
    }
    if (!match) { try { await ds.read(); } catch (e) {} match = find(); }
    if (!match) {
      if(exact)log(diagnosticLabel+' options: '+JSON.stringify({wanted:text,expectedId,valueField:w.options?.dataValueField||null,available:dropdownDataItems(w).slice(0,40).map(d=>({label:dropdownText(d,tf),id:w.options?.dataValueField?(typeof d.get==='function'?d.get(w.options.dataValueField):d[w.options.dataValueField]):null}))}));
      return false;
    }
    if (exact) {
      // Use Kendo's real option-click path. A fabricated select event can run
      // Nexvia's handler before Kendo has selected/bound a data item, leaving
      // the handler reading .name from null even when the displayed text exists.
      const option = () => dropdownOptions(w, match, text).node;
      let node = option();
      if (!node && w.open) {
        if (typeof w.focus === 'function') w.focus();
        w.open(); await sleep(100); node = option();
      }
      for (let i = 0; i < 25 && !node; i++) {
        await sleep(200);
        match = find();
        if (!match) return false;
        node = option();
      }
      if (!node) {
        logDropdownDiagnostic(w, match, text, 'Matching option not rendered, not visible or ambiguous',controlLabel);
        throw new Error('The exact dropdown option is not ready. See the '+diagnosticLabel+' dropdown diagnostic in the log. Finish or cancel the row in Nexvia, then compare again.');
      }
      fire(node);
      for (let i = 0; i < 25; i++) {
        const selected = typeof w.dataItem === 'function' ? w.dataItem() : null;
        const shown = typeof w.text === 'function' ? w.text() : dropdownText(selected, tf);
        const bound = typeof w.dataItem !== 'function' || (selected != null && normalizedText(dropdownText(selected, tf)) === t);
        const vf = w.options?.dataValueField;
        const expectedId = vf ? (typeof match.get === 'function' ? match.get(vf) : match[vf]) : undefined;
        const selectedId = selected && vf ? (typeof selected.get === 'function' ? selected.get(vf) : selected[vf]) : w.value?.();
        const sameId = expectedId == null || selectedId != null && String(selectedId) === String(expectedId);
        if (normalizedText(shown) === t && bound && sameId && (typeof w.value !== 'function' || String(w.value() ?? '').trim())) {
          if (w.close) w.close();
          return true;
        }
        await sleep(100);
      }
      logDropdownDiagnostic(w, match, text, 'Clicked option did not bind the expected selection',controlLabel);
      throw new Error('Nexvia did not bind the clicked '+controlLabel+' option. Finish or cancel the row and compare again.');
    }
    w.select((d) => d === match);
    w.trigger('change');
    if (w.close) w.close();
    return true;
  }

  async function selectMeasureByText(w,value) {
    const tf=w.options?.dataTextField,vf=w.options?.dataValueField;
    const label=()=>resolveMeasureLabel(value,dropdownDataItems(w).map(item=>dropdownText(item,tf)));
    if(typeof w.focus==='function')w.focus();
    if(typeof w.open==='function'){w.open();await sleep(Math.max(100,CFG.stepDelay));}
    let wanted=label();
    if(!wanted){try{await w.dataSource?.read();}catch{}wanted=label();}
    if(!wanted&&typeof w.search==='function'){
      w.search(measureCandidates(value)[0]||String(value));
      for(let n=0;n<25&&!wanted;n++){await sleep(200);wanted=label();}
    }
    const matches=wanted?dropdownDataItems(w).filter(item=>normalizedText(dropdownText(item,tf))===normalizedText(wanted)):[];
    if(matches.length!==1){
      log('Measure options: '+JSON.stringify({wanted:String(value),reason:matches.length?'ambiguous label':'no equivalent option',valueField:vf||null,available:dropdownDataItems(w).slice(0,40).map(item=>({label:dropdownText(item,tf),id:vf?(typeof item.get==='function'?item.get(vf):item[vf]):null}))}));
      return '';
    }
    const item=matches[0],id=vf?(typeof item.get==='function'?item.get(vf):item[vf]):null;
    if(!(await selectByText(w,wanted,true,id,'Measure')))return '';
    if(normalizedText(wanted)!==normalizedText(value))log('Measure: '+value+' uses Nexvia '+wanted+'; quoted quantity and unit price are unchanged.');
    return wanted;
  }

  async function editCell(row, headerText, value, expectedId = null) {
    try { return await editCellValue(row, headerText, value, expectedId); }
    catch (error) { throw new Error(`Could not set ${headerText}: ${error.message}`); }
  }

  async function editCellValue(row, headerText, value, expectedId = null) {
    if (value === '' || value == null) return true;
    row = liveRow(row);
    await revealEditableColumn(row,headerText);
    row = liveRow(row);
    let cell = cellIn(row, headerText);
    if (!cell) { log(`Column not found: ${headerText}`); return false; }
    cell.scrollIntoView({ block: 'nearest', inline: 'center' });
    const visible = (el) => el && (!el.getClientRects || el.getClientRects().length > 0);
    const editor = () => visibleEditor(cell);
    const activeWidget = () => {
      const w = widgetIn(cell);
      if (!w || !w.options || w.options.enable === false || w.options.enabled === false || w.options.readonly) return null;
      const source = w.element && (w.element[0] || w.element);
      if (source && (source.disabled || source.readOnly)) return null;
      const wrapper = w.wrapper && (w.wrapper[0] || w.wrapper);
      return editor() || visible(wrapper) ? w : null;
    };
    const grid = kGrid(row);
    const gridMode = grid && (typeof grid.options?.editable === 'object' ? grid.options.editable.mode : grid.options?.editable);
    const attempts = [
      () => {
        if (gridMode === false || gridMode === 'popup') return false;
        if (gridMode === 'inline' && grid.editRow) { grid.editRow(window.jQuery(row)); return true; }
        if (grid && grid.editCell) { grid.editCell(window.jQuery(cell)); return true; }
        return false;
      },
      () => { fire(cell); return true; },
      () => { cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; },
    ];
    // Existing PO cells can need the grid's edit command or a double click.
    // Reacquire cells when opening an editor causes Nexvia to redraw the row.
    for (const open of attempts) {
      if (editor() || activeWidget()) break;
      if (!open()) continue;
      for (let i = 0; i < 10; i++) {
        await sleep(100);
        row = liveRow(row);
        cell = cellIn(row, headerText);
        if (!cell) break;
        if (editor() || activeWidget()) break;
      }
      if (!cell) { log(`Column disappeared while editing: ${headerText}`); return false; }
    }
    const markedWidget = () => !!window.jQuery && [...cell.querySelectorAll('[data-role]')].some((el) =>
      /^(dropdownlist|combobox|autocomplete|multicolumncombobox|numerictextbox)$/i.test(el.getAttribute?.('data-role') || el.dataset?.role || ''));
    // Do not type a label into the underlying input before Nexvia has created
    // its widget/binding: the displayed text could otherwise leave its ID empty.
    for (let i = 0; i < 25 && markedWidget() && !activeWidget(); i++) {
      await sleep(100);
      row = liveRow(row); cell = cellIn(row, headerText);
      if (!cell) throw new Error('The editor disappeared during a grid redraw. Compare again.');
    }
    if (markedWidget() && !activeWidget()) throw new Error('The dropdown or numeric editor is not ready. Finish or cancel the row in Nexvia and compare again.');
    const commit = async () => {
      const ed = editor();
      if (ed && ed.blur) ed.blur();
      if (grid && gridMode !== 'inline' && gridMode !== 'popup' && grid.closeCell) grid.closeCell();
      await sleep(CFG.stepDelay);
    };
    const w = activeWidget();
    if (w) {
      const role = (w.options?.name || '').toLowerCase();
      if (/dropdown|combo|autocomplete|multicolumn/.test(role)) {
        const ok = headerText===CFG.cols.measure?await selectMeasureByText(w,value):await selectByText(w, value, headerText === CFG.cols.breakdown || headerText === CFG.cols.tax,expectedId);
        if (!ok) log(`No "${value}" option in ${headerText}`);
        if (ok) await commit();
        return ok;
      }
      if (w.value) {                       // NumericTextBox etc.
        w.value(value);
        // Notify native input bindings as well as the widget listeners.
        // A widget-only change can leave the row's required input empty.
        const source = w.element && (w.element[0] || w.element);
        if (source && /^(INPUT|TEXTAREA)$/.test(source.tagName)) setNative(source, String(value));
        const shown = editor();
        if (shown && shown !== source && !numberMatches(headerText, num(shown.value), Number(value))) {
          setNative(shown, String(value));
        }
        w.trigger('change');
        await commit();
        return true;
      }
    }

    const ed = editor();
    if (!ed) { log(`No editable control for ${headerText}. Open the row for editing in Nexvia and compare again.`); return false; }
    if (ed.tagName === 'SELECT') {
      const measure=headerText===CFG.cols.measure,options=[...ed.options].filter(o=>!o.disabled&&o.getAttribute?.('aria-disabled')!=='true');
      const wanted=measure?resolveMeasureLabel(value,options.map(o=>o.text)):value;
      const exact = options.filter((o) => normalizedText(o.text) === normalizedText(wanted)&&(expectedId==null||String(o.value)===String(expectedId)));
      const opt = measure||headerText === CFG.cols.breakdown || headerText === CFG.cols.tax ? (exact.length === 1 ? exact[0] : null) :
        exact[0] || options.find((o) => normalizedText(o.text).includes(normalizedText(value)));
      if (!opt||measure&&!String(opt.value??'').trim()) {
        if(measure)log('Measure options: '+JSON.stringify({wanted:String(value),reason:'no unique enabled equivalent option',available:options.map(o=>({label:o.text,id:o.value}))}));
        log(`No "${value}" option in ${headerText}`); return false;
      }
      ed.value = opt.value; ed.dispatchEvent(new Event('change', { bubbles: true }));
      if(measure&&(String(ed.value)!==String(opt.value)||normalizedText(ed.options[ed.selectedIndex]?.text)!==normalizedText(wanted)))throw Error('Nexvia did not bind the selected Measure option. Review the row before retrying.');
    } else {
      if(expectedId!=null)throw Error('The Breakdown ID cannot be bound through a plain text editor. Open the Nexvia dropdown before retrying.');
      ed.focus();
      setNative(ed, headerText===CFG.cols.measure?(measureCandidates(value)[0]||String(value)):String(value));
    }
    await commit();
    return true;
  }

  function liveRow(row) {
    if (row && row.isConnected !== false) return row;
    const uid = row && row.getAttribute('data-uid');
    const current = uid && rowEls().find((r) => r.getAttribute('data-uid') === uid);
    if (!current) throw new Error('Nexvia redrew the PO row and it could not be found again. Compare again.');
    return current;
  }

  function gridColumn(grid, title) {
    const columns = [];
    const walk = (cols) => cols.forEach((c) => { columns.push(c); if (c.columns) walk(c.columns); });
    walk(grid.columns || []);
    const clean = (text) => String(text || '').replace(/<[^>]*>/g, '').trim().toLowerCase();
    return columns.find((c) => c.field && clean(c.title) === title.toLowerCase()) ||
      columns.find((c) => c.field && clean(c.title).startsWith(title.toLowerCase()));
  }

  function visibleEditor(cell, editableOnly = true) {
    if (!cell) return null;
    return [...cell.querySelectorAll('input:not([type=checkbox]):not([type=hidden]), textarea, select')]
      .find((el) => (!el.getClientRects || el.getClientRects().length > 0) &&
        (!editableOnly || (!el.disabled && !el.readOnly))) || null;
  }

  function readNumber(row, headerText, saved = false) {
    const grid = kGrid(row);
    const column = grid && gridColumn(grid, headerText);
    const model = column && grid.dataItem(row);
    const bound = model && (model.get ? model.get(column.field) : model[column.field]);
    if (saved && model) return num(bound);
    const cell = cellIn(row, headerText);
    const input = visibleEditor(cell, false);
    // An empty live input is empty even when the model still has an old/default
    // quantity. Do not skip filling a required input because that model matches.
    if (input) return num(input.value);
    if (bound != null && !isNaN(num(bound))) return num(bound);
    const widget = cell && widgetIn(cell);
    if (widget && widget.value && !isNaN(num(widget.value()))) return num(widget.value());
    return num(cellText(row, headerText));
  }

  function numberMatches(header, actual, expected) {
    return Number.isFinite(actual) && Number.isFinite(expected) &&
      (header === CFG.cols.quantity ? Math.abs(actual - expected) < 0.000001 : cents(actual, expected));
  }

  async function setNumber(row, header, value) {
    if (!Number.isFinite(value)) throw new Error(`Invalid number for ${header}: ${value}`);
    if (numberMatches(header, readNumber(liveRow(row), header), value)) return;
    if (header === CFG.cols.amount) {
      // Give Nexvia time to calculate read-only totals after quantity/rate changes.
      for (let i = 0; i < 5; i++) {
        await sleep(100);
        if (numberMatches(header, readNumber(liveRow(row), header), value)) return;
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await editCell(liveRow(row), header, value))) throw new Error(`Could not edit ${header}. No price change was confirmed for this line.`);
      for (let i = 0; i < 5; i++) {
        if (numberMatches(header, readNumber(liveRow(row), header), value)) return;
        await sleep(100);
      }
    }
    throw new Error(`Could not set ${header}: Nexvia shows ${readNumber(liveRow(row), header)}; expected ${value}.`);
  }

  // Saving Amount can make Nexvia store Amount / Qty as an unrounded rate.
  // Accept that specific recalculation only when both quantities and amounts
  // match and the intended rate rounds to the same invoice amount.
  function poNumbersMatch(actual, expected) {
    if (!numberMatches(CFG.cols.quantity, actual.quantity, expected.quantity) ||
        !numberMatches(CFG.cols.amount, actual.amount, expected.amount) ||
        !Number.isFinite(actual.unitCost) || !Number.isFinite(expected.unitCost)) return false;
    if (numberMatches(CFG.cols.unitCost, actual.unitCost, expected.unitCost)) return true;
    if (!expected.quantity || !cents(r2(expected.quantity * expected.unitCost), expected.amount)) return false;
    const derived = actual.amount / actual.quantity;
    return Math.abs(actual.unitCost - derived) <= Math.max(1e-8, Math.abs(derived) * 1e-12);
  }

  async function verifyPoLine(identity, expected) {
    if (!identity) throw new Error('Could not identify the added PO line for verification.');
    let current;
    let actual;
    for (let i = 0; i < 10; i++) {
      current = resolvePoLine(identity);
      actual = current && {
        quantity: readNumber(current.row, CFG.cols.quantity, true),
        unitCost: readNumber(current.row, CFG.cols.unitCost, true),
        amount: readNumber(current.row, CFG.cols.amount, true),
      };
      if (actual && poNumbersMatch(actual, expected) &&
          (!expected.tax || normalizedText(current.tax) === normalizedText(expected.tax))) return current;
      await sleep(200);
    }
    const shown = actual ? `qty ${actual.quantity}, unit $${actual.unitCost}, amount $${actual.amount}${expected.tax ? ', Tax '+current.tax+' (wanted '+expected.tax+')' : ''}` : 'line not found';
    throw new Error(`Nexvia did not keep the expected values: ${shown}; wanted qty ${expected.quantity}, unit $${expected.unitCost}, amount $${expected.amount}. Review the line and compare again.`);
  }

  function kGrid(row) {
    if (!window.jQuery) return null;
    const g = window.jQuery(row).closest('[data-role=grid]');
    return g.length ? g.data('kendoGrid') : null;
  }

  function validationError() {
    const m = [...document.querySelectorAll('.k-invalid-msg, .k-tooltip-validation, [role=alert]')]
      .find((e) => e.offsetParent && !(panel && panel.contains(e)) && /required|invalid|select a/i.test(e.textContent));
    return m ? m.textContent.trim() : '';
  }

  function openRowEditors(row) {
    return row ? [...row.querySelectorAll('input:not([type=checkbox]):not([type=hidden]), textarea, select')]
      .filter((el) => (!el.getClientRects || el.getClientRects().length) && !el.disabled && !el.readOnly) : [];
  }

  function rowIsEditing(row) {
    if (!row) return false;
    if (row.matches('.k-grid-edit-row, .k-edit-row') || row.querySelector('.k-edit-cell')) return true;
    const grid = kGrid(row);
    const element = grid && grid.editable && grid.editable.element;
    const container = element && (element[0] || element);
    // Some columns keep inputs/dropdowns visible after a successful save.
    // Only an actual grid edit session means the row is still being committed.
    return !!(container && container.nodeType && row.contains(container));
  }

  async function cancelExtraBlank(before) {
    let blank;
    const blanks = () => rowEls().filter((r) => !cellText(r, CFG.cols.description));
    for (let i = 0; i < 10; i++) {
      const candidates = blanks().filter((r) => {
        const uid = r.getAttribute('data-uid');
        return uid ? !before.uids.has(uid) : !before.blankCount && !before.rows.has(r);
      });
      if (candidates.length > 1) throw new Error('Cannot identify the extra blank PO row safely. Cancel it in Nexvia and compare again.');
      if (candidates.length === 1) { blank = candidates[0]; break; }
      await sleep(200);
    }
    if (!blank) {
      if (blanks().length > before.blankCount) throw new Error('Cannot identify the extra blank PO row safely. Cancel it in Nexvia and compare again.');
      return; // Some grids only close the filled row on the first add-row click.
    }
    const uid = blank.getAttribute('data-uid');
    const grid = kGrid(blank);
    const stillPresent = () => {
      const inModel = uid && grid && grid.dataSource && grid.dataSource.getByUid && grid.dataSource.getByUid(uid);
      const inRows = uid ? rowEls().some((r) => r.getAttribute('data-uid') === uid) : blank.isConnected;
      return inModel || inRows || blanks().length > before.blankCount;
    };
    const escape = (target) => {
      if (target.focus) target.focus();
      for (const type of ['keydown', 'keyup']) target.dispatchEvent(new KeyboardEvent(type,
        { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    };
    escape(openRowEditors(blank).find((el) => el.tagName !== 'TEXTAREA') || blank);
    for (let i = 0; i < 10; i++) {
      await sleep(200);
      if (!stillPresent()) return;
      if (i === 1) {
        // A dropdown can consume the first Escape. Only cancel the identified
        // blank draft; never delete a filled row to dismiss its editor.
        const current = uid ? rowEls().find((r) => r.getAttribute('data-uid') === uid) : blank;
        if (!current || cellText(current, CFG.cols.description)) break;
        if (grid && grid.cancelRow) {
          const result = grid.cancelRow();
          if (result && typeof result.then === 'function') await result;
        } else escape(current);
      }
    }
    throw new Error('The extra blank PO row could not be cancelled. Press Esc on that blank row, then compare again before retrying.');
  }

  async function saveRow(row) {
    row = liveRow(row);
    const active = document.activeElement;
    if (active && row.contains(active) && active.blur) active.blur();
    row = liveRow(row);
    const g = kGrid(row);
    if (g) {
      const editable = g.options && g.options.editable;
      const mode = editable && typeof editable === 'object' ? editable.mode : editable;
      const inline = mode === 'inline' || mode === 'popup' ||
        ((mode == null || mode === true) && row.matches('.k-grid-edit-row, .k-edit-row'));
      const result = inline && g.saveRow ? g.saveRow() : g.closeCell();
      if (result && typeof result.then === 'function') await result;
    } else {
      const button = [...row.querySelectorAll('a, button, [role=button]')].find((el) =>
        el.offsetParent && (el.matches('.k-grid-update, .k-grid-save-command, [data-command="update"]') ||
          [el.getAttribute('title'), el.getAttribute('aria-label'), el.textContent]
            .some((s) => /^(save|update)(\s+(this\s+)?(line|row|item))?$/i.test(String(s || '').trim()))));
      if (button) fire(button);
      else if (openRowEditors(row).length) {
        const target = openRowEditors(row).find((el) => el.tagName !== 'TEXTAREA') || row;
        for (const type of ['keydown', 'keypress', 'keyup']) {
          target.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
      }
    }
    // Nexvia can keep the row open after Enter or a grid save command. Run
    // its outside-click handler too, without opening another blank PO row.
    const title = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, legend, label, div, span')]
      .find((e) => e.offsetParent && !row.contains(e) && !(panel && panel.contains(e)) &&
        !e.closest('a, button, [role=button]') && /^items and materials$/i.test(e.textContent.trim()));
    const outside = title || gridRoot();
    if (outside && !row.contains(outside)) fire(outside);
    // Numeric values can be in the model before the inline row is committed.
    // Deleting another row at that point can cancel the last new row.
    let advance = null;
    for (let i = 0; i < 50; i++) {
      await sleep(Math.max(200, CFG.stepDelay));
      if (!rowIsEditing(liveRow(row))) {
        if (advance) {
          await cancelExtraBlank(advance);
          if (rowIsEditing(liveRow(row))) throw new Error('The filled PO row did not stay saved after cancelling the extra blank row. Compare again.');
        }
        const err = validationError();
        if (err) throw new Error('Nexvia says: ' + err);
        return;
      }
      const err = validationError();
      if (err) throw new Error('Nexvia says: ' + err);
      if (i === 4) {
        const button = findAddBtn();
        if (button) {
          const rows = rowEls();
          advance = { rows: new Set(rows), uids: new Set(rows.map((r) => r.getAttribute('data-uid')).filter(Boolean)),
            blankCount: rows.filter((r) => !cellText(r, CFG.cols.description)).length };
          log('Confirming row via Click To Add New Row; the extra blank row will be cancelled.');
          const target = button.closest('td') || button;
          target.scrollIntoView({ block: 'center' });
          fire(target);
        }
      }
    }
    throw new Error('The PO line is still in edit mode. Confirm the row in Nexvia and compare again before continuing.');
  }

  function findAddBtn() {
    return [...document.querySelectorAll('a, button, td, div, span')]
      .filter((e) => e.offsetParent && e.textContent.trim().endsWith(CFG.addRowText))
      .sort((a, b) => a.textContent.length - b.textContent.length)[0];
  }

  // true if Nexvia already put a value in this cell (e.g. its automatic defaults)
  function hasValue(row, headerText) {
    const c = cellIn(row, headerText);
    if (!c) return false;
    const w = widgetIn(c);
    if (w && w.value && String(w.value() ?? '').trim()) return true;
    const shown = c.querySelector('.k-input-value-text, .k-input, input:not([type=hidden])');
    const t = shown ? (shown.tagName === 'INPUT' ? shown.value : shown.textContent) : c.textContent;
    return !!String(t || '').trim();
  }

  // Text currently shown in a cell (dropdown value or plain text)
  function cellText(row, headerText) {
    const c = cellIn(row, headerText);
    if (!c) return '';
    const w = widgetIn(c);
    if (w && w.text) return String(w.text() || '').trim();
    const select = c.querySelector('select');
    if (select) return String(select.options[select.selectedIndex]?.text || '').replace(/\s+/g, ' ').trim();
    const shown = c.querySelector('.k-input-value-text, .k-input, input:not([type=hidden])');
    const t = shown ? (shown.tagName === 'INPUT' ? shown.value : shown.textContent) : c.textContent;
    return String(t || '').replace(/\s+/g, ' ').trim();
  }

  // Set a field directly on the grid's data (used for Supplier Ref)
  function setViaModel(row, titlePrefix, value) {
    const g = kGrid(row) || kendoGridFor(gridRoot());
    if (!g || !g.columns) return false;
    const flat = [];
    const walk = (cols) => cols.forEach((c) => { flat.push(c); if (c.columns) walk(c.columns); });
    walk(g.columns);
    const clean = (t) => String(t || '').replace(/<[^>]*>/g, '').trim().toLowerCase();
    const col = flat.find((c) => c.field && clean(c.title).startsWith(titlePrefix.toLowerCase())) ||
      flat.find((c) => c.field && /supplier.?ref/i.test(c.field) && /supplier/i.test(titlePrefix));
    const item = g.dataItem(row);
    if (!col || !item || typeof item.set !== 'function' || typeof item.get !== 'function') return false;
    item.set(col.field, value);
    return String(item.get(col.field) ?? '') === String(value);
  }

  function verifySupplierReference(row, ref) {
    const actual = cellText(liveRow(row), CFG.cols.supplierRef);
    if (actual !== ref) throw new Error(`Supplier Ref mismatch: wanted "${ref}"; Nexvia shows "${actual}". Review the line and compare again.`);
  }

  async function setSupplierReference(row, ref) {
    if (cellText(liveRow(row), CFG.cols.supplierRef) === ref) return;
    await editCell(liveRow(row), CFG.cols.supplierRef, ref);
    if (cellText(liveRow(row), CFG.cols.supplierRef) !== ref &&
        !setViaModel(liveRow(row), CFG.cols.supplierRef, ref)) {
      throw new Error('Could not set Supplier Ref. Review the line and compare again.');
    }
    verifySupplierReference(row, ref);
  }

  function kendoGridFor(root) {
    if (!window.jQuery || !root) return null;
    const $r = window.jQuery(root);
    let g = $r.closest('[data-role=grid]');
    if (!g.length) g = $r.find('[data-role=grid]').first();
    return g.length ? g.data('kendoGrid') : null;
  }

  // every data row in the PO grid
  function rowEls() {
    const root = gridRoot();
    if (!root) return [];
    return [...root.querySelectorAll('tr, [role=row]')].filter((r) =>
      r.offsetParent && !r.querySelector('th, [role=columnheader]') &&
      !r.textContent.includes(CFG.addRowText) &&
      r.querySelectorAll('td, [role=gridcell]').length > 5);
  }

  function blankRow() {
    return rowEls().find((r) => {
      const c = cellIn(r, CFG.cols.description);
      if (!c) return false;
      const inp = c.querySelector('input, textarea');
      return !(inp ? inp.value : c.textContent).trim();
    });
  }

  async function addRow() {
    const blank = blankRow();
    if (blank) { log('Using existing blank row'); return blank; }
    const before = new Set(rowEls());
    const beforeUids = new Set([...before].map((r) => r.getAttribute('data-uid')).filter(Boolean));
    const tries = [
      () => {
        const b = findAddBtn();
        if (!b) return;
        const td = b.closest('td') || b;
        td.scrollIntoView({ block: 'center' });
        fire(td);
        return 'Nexvia add-row click';
      },
      () => {
        const b = findAddBtn();
        if (b && window.jQuery) { window.jQuery(b.closest('td') || b).trigger('click'); return 'jQuery click'; }
      },
      () => { const b = findAddBtn(); if (b) { fire(b); return 'inner click'; } },
      () => { const g = kendoGridFor(gridRoot()); if (g && g.addRow) { g.addRow(); return 'grid addRow (no Nexvia defaults)'; } },
    ];
    for (const t of tries) {
      let how = null;
      try { how = t(); } catch (e) { console.warn('[Quote→PO]', e); }
      if (!how) continue;
      for (let i = 0; i < 20; i++) {
        await sleep(200);
        const current = rowEls();
        const nw = current.find((r) => {
          const uid = r.getAttribute('data-uid');
          return uid && !beforeUids.has(uid);
        });
        if (nw) return nw;
        const b2 = blankRow();
        if (b2) return b2;
        // DOM redraws can replace every row. Only use element identity when
        // some original rows survived; otherwise it can select an existing line.
        if (!before.size || current.some((r) => before.has(r))) {
          const fresh = current.filter((r) => !before.has(r));
          if (fresh.length === 1) return fresh[0];
        }
      }
      log(`Add row via ${how} didn't work, trying next way...`);
    }
    const b = findAddBtn(), root = gridRoot();
    log('DEBUG: grid=' + (root ? root.tagName + '.' + root.className : 'none') +
      ' rows=' + rowEls().length + ' kendo=' + !!window.kendo + ' jquery=' + !!window.jQuery +
      ' button=' + (b ? b.outerHTML.slice(0, 250) : 'none'));
    throw new Error('New row did not appear.');
  }

  function breakdownInfo(row) {
    try {
      const summarize = (value, depth = 0) => {
        if (typeof value === 'string') return value.slice(0, 240);
        if (value == null || typeof value !== 'object') return value;
        if (Array.isArray(value)) return `[${value.length} items]`;
        if (depth > 1) return '[object]';
        const data = typeof value.toJSON === 'function' ? value.toJSON() : value;
        if (data == null || typeof data !== 'object') return summarize(data, depth + 1);
        const keys = Object.keys(data).filter((key) => /^(id|uid|value|name|description|code|type|text|label|breakdownid|breakdowntypeid|assemblyid)$/i.test(key));
        return Object.fromEntries(keys.slice(0, 10).map((key) => [key, summarize(data[key], depth + 1)]));
      };
      const grid = kGrid(row), column = grid && gridColumn(grid, CFG.cols.breakdown);
      const model = grid && grid.dataItem(row);
      const cell = cellIn(row, CFG.cols.breakdown), widget = cell && widgetIn(cell);
      const editor = cell && visibleEditor(cell, false);
      const read = (field) => model && (model.get ? model.get(field) : model[field]);
      const related = model ? Object.keys(model).filter((key) =>
        /(?:breakdown|assembly)(?:id|type|name|description|code){0,3}$/i.test(key)) : [];
      return { uid: row.getAttribute ? row.getAttribute('data-uid') || '' : '',
        shown: cellText(row, CFG.cols.breakdown), field: column && column.field,
        bound: column && summarize(read(column.field)),
        related: Object.fromEntries(related.slice(0, 10).map((field) => [field, summarize(read(field))])),
        widget: widget ? { name: widget.options.name, textField: widget.options.dataTextField,
          valueField: widget.options.dataValueField, value: widget.value && summarize(widget.value()),
          text: widget.text && widget.text(), selectHandlers: widget._events?.select?.length || 0 } : null,
        editor: editor ? { tag: editor.tagName, name: editor.name, value: editor.value,
          binding: editor.getAttribute('data-bind') } : null };
    } catch (error) { return { diagnosticError: error.message }; }
  }

  function breakdownIdentity(row) {
    const read=(obj,key)=>obj&&key?(typeof obj.get==='function'?obj.get(key):obj[key]):undefined;
    const id=value=>{if(typeof value==='number'&&Number.isFinite(value))return String(value);if(typeof value==='string'&&/^(?:[A-Za-z]+_)?[0-9]+$|^[a-f0-9]{8}-[a-f0-9-]{27,}$/i.test(value))return value;return '';};
    const grid=kGrid(row),column=grid&&gridColumn(grid,CFG.cols.breakdown),model=grid&&grid.dataItem(row);
    if(!model||!column)return '';
    const values=[];
    const add=value=>{const scalar=id(value);if(scalar)values.push(scalar);else if(value&&typeof value==='object')for(const key of ['id','value','breakdownId','breakdownTypeId','assemblyId']){const found=id(read(value,key));if(found)values.push(found);}};
    add(read(model,column.field));
    if(column.field.includes('.'))add(read(model,column.field.split('.')[0]));
    for(const key of Object.keys(model.toJSON?.()||model).filter(key=>/^(?:breakdown(?:type)?|assembly)(?:_?id)?$/i.test(key)))add(read(model,key));
    const unique=[...new Set(values)];if(unique.length===1)return unique[0];
    // An active, bound dropdown supplies its exact ID when the model stores only text.
    if(!unique.length){const cell=cellIn(row,CFG.cols.breakdown),widget=cell&&widgetIn(cell);if(widget&&typeof widget.value==='function'&&typeof widget.text==='function'&&normalizedText(widget.text())===normalizedText(cellText(row,CFG.cols.breakdown)))return id(widget.value());}
    return '';
  }

  async function verifyBreakdown(row, expected, expectedId = null) {
    let actual = '';
    for (let i = 0; i < 10; i++) {
      actual = cellText(liveRow(row), CFG.cols.breakdown);
      if (normalizedText(actual) === normalizedText(expected)&&(!expectedId||breakdownIdentity(liveRow(row))===String(expectedId))) return;
      await sleep(200);
    }
    log('Breakdown diagnostic (saved mismatch): ' + JSON.stringify(breakdownInfo(liveRow(row))));
    throw new Error(`Breakdown Type mismatch: wanted "${expected}"; Nexvia shows "${actual || '(blank)'}". Review the new line and compare again.`);
  }

  // Fill one brand-new row (used by quote import and for extra invoice lines)
  async function fillNewRow(it, acct, ref, requireBreakdown = false) {
    const breakdown = $('qbd').value.trim();
    if (requireBreakdown && !breakdown) throw new Error('Choose a Breakdown Type before adding invoice lines.');
    const referenceRow = requireBreakdown && readPoLines().find((line) => normalizedText(line.breakdown) === normalizedText(breakdown));
    const referenceInfo = referenceRow && breakdownInfo(referenceRow.row);
    const references=requireBreakdown?readPoLines().filter(line=>normalizedText(line.breakdown)===normalizedText(breakdown)):[];
    const referenceIds=[...new Set(references.map(line=>breakdownIdentity(line.row)).filter(Boolean))];
    if(referenceIds.length>1)throw Error('Existing PO lines use different Breakdown IDs for the same label. Select the intended classification in Nexvia before importing.');
    const breakdownId=referenceIds[0]||null;
    if(referenceInfo&&!breakdownId)log('Breakdown reference identity could not be read: '+JSON.stringify(referenceInfo));
    if(breakdownId)log('Using existing PO Breakdown ID: '+breakdownId+' for '+breakdown);
    const original = await addRow();
    const row = () => liveRow(original);
    if (!(await editCell(row(), CFG.cols.description, it.description))) throw new Error('Could not edit Item Description.');
    if (!(await editCell(row(), CFG.cols.acct, acct))) throw new Error(`Acct# "${acct}" not found in list`);
    if (it.measure && !(await editCell(row(), CFG.cols.measure, it.measure))) throw new Error(`Could not set Measure "${it.measure}".`);
    if (ref) await setSupplierReference(row(), ref);
    const tax = it.tax || $('qtaxv').value.trim() || 'GST Applied';
    if (cellText(row(), CFG.cols.tax).toLowerCase() !== tax.toLowerCase()) {
      if (!(await editCell(row(), CFG.cols.tax, tax))) throw new Error(`Tax: no option matching "${tax}"`);
    }
    for (const [col, id] of [[CFG.cols.costCat, 'qcc'], [CFG.cols.breakdown, 'qbd']]) {
      const v = $(id).value.trim();
      // Existing POs no longer supply the breakdown default for added lines.
      const required = requireBreakdown && col === CFG.cols.breakdown;
      if (!v || (!required && hasValue(row(), col))) continue;
      if (!(await editCell(row(), col, v, col===CFG.cols.breakdown?breakdownId:null))) throw new Error(`${col}: no option matching "${v}"`);
    }
    if (requireBreakdown) await verifyBreakdown(row(), breakdown, breakdownId);
    // Account/tax/breakdown changes can rebuild numeric editors or reset Qty.
    // Finish classifications first, then fill and check the numeric inputs.
    const amt = !isNaN(it.amount) ? it.amount : r2(it.quantity * it.unitCost);
    const fillNumbers = async () => {
      await setNumber(row(), CFG.cols.quantity, it.quantity);
      await setNumber(row(), CFG.cols.unitCost, it.unitCost);
      await setNumber(row(), CFG.cols.quantity, it.quantity);
      await setNumber(row(), CFG.cols.amount, amt);
    };
    await fillNumbers();
    const beforeSave = requireBreakdown && breakdownInfo(row());
    await saveRow(row());
    if (requireBreakdown) {
      try { await verifyBreakdown(row(), breakdown, breakdownId); }
      catch (error) {
        if (referenceInfo) log('Breakdown diagnostic (existing reference): ' + JSON.stringify(referenceInfo));
        log('Breakdown diagnostic (before save): ' + JSON.stringify(beforeSave));
        log(`Nexvia did not retain Breakdown Type "${breakdown}". Reapplying it once and checking the saved row again.`);
        if (!(await editCell(row(), CFG.cols.breakdown, breakdown, breakdownId))) throw error;
        await verifyBreakdown(row(), breakdown, breakdownId);
        await fillNumbers();
        await saveRow(row());
        await verifyBreakdown(row(), breakdown, breakdownId);
      }
    }
    if (ref) verifySupplierReference(row(), ref);
    const savedRow = row();
    if(it.measure&&!measureSelectionMatches(it.measure,cellText(savedRow,CFG.cols.measure)))throw new Error('Nexvia did not keep Measure '+it.measure+'. Review this line before retrying.');
    if (it.tax && normalizedText(cellText(savedRow, CFG.cols.tax)) !== normalizedText(it.tax)) throw new Error('Nexvia did not keep Tax '+it.tax+'. Review this line before retrying.');
    return { row: savedRow, uid: savedRow.getAttribute ? savedRow.getAttribute('data-uid') || '' : '',
      description: it.description, breakdown: requireBreakdown ? breakdown : undefined };
  }

  function checkAcct() {
    const acct = $('qacct').value.trim();
    if (!acct) { $('qacct').focus(); $('qacct').style.borderColor = '#c0392b'; log('Enter an Acct# first (required by Nexvia).'); toast('Choose an Acct# for the new lines before applying changes', false); return ''; }
    $('qacct').style.borderColor = '';
    localStorage.setItem('qpoAcct', acct);
    ['qcc', 'qbd'].forEach((id) => localStorage.setItem('qpo2_' + id, $(id).value.trim()));
    localStorage.setItem('qpoTax', $('qtaxv').value.trim() || 'GST Applied');
    return acct;
  }

  function documentReferences() {
    const files=Array.from($('qfile')?.files || []);
    const refs=files.length>1?files.map((file,index)=>({file,reference:$('qdocref'+index)?.value.trim()||'',input:$('qdocref'+index)})):[];
    if(files.length<=1 || $('qtext')?.value.trim())refs.push({reference:$('qref').value.trim(),input:$('qref')});
    return refs;
  }

  function checkSupplierRef() {
    const refs=documentReferences(),missing=refs.find(r=>!r.reference);
    refs.forEach(r=>{if(r.input)r.input.style.borderColor=r.reference?'':'#c0392b';});
    if(missing){missing.input?.focus();log('Enter a Supplier Ref first (supplier quote, invoice or order reference) for each document. No PO changes were made.');toast('Supplier Ref is required for each document',false);return '';}
    const seen=new Set();
    for(const r of refs.filter(r=>r.file)){
      const key=normalizedText(r.reference);
      if(seen.has(key)){log('Two selected PDFs use the same Supplier Ref. Combine pages of one invoice into one PDF, or correct the references. No PO changes were made.');toast('Each invoice PDF needs its own Supplier Ref',false);return '';}
      seen.add(key);
    }
    return refs[0]?.reference||'';
  }

  async function setBatchNotes(refs) {
    refs=[...new Set(refs.filter(Boolean))];
    if(refs.length>1){
      const input=poNotesBox();let value=input.value;
      for(const ref of refs)if(!value.split(/\r?\n/).some(line=>line.trim()==='Supplier reference: '+ref))value+=(value&&!/\n$/.test(value)?'\n':'')+'Supplier reference: '+ref;
      if(input.maxLength>0 && value.length>input.maxLength)throw new Error('The supplier references would exceed the PO Notes length limit. No PO lines were changed.');
    }
    for(const ref of refs)await setPoNotesReference(ref);
  }

  function poNotesBox() {
    const matches = [...document.querySelectorAll('textarea')].filter((el) =>
      !(panel && panel.contains(el)) && el.getClientRects().length &&
      /^enter any notes here[.!…]*$/i.test((el.getAttribute('placeholder') || '').trim()));
    if (matches.length !== 1) throw new Error('Could not identify a single PO Notes box (Enter any notes here). Review the PO before continuing.');
    const input = matches[0];
    if (input.disabled || input.readOnly) throw new Error('The PO Notes box is not editable. Review the PO before continuing.');
    return input;
  }

  function verifyPoNotesReference(ref) {
    if (!poNotesBox().value.split(/\r?\n/).some((line) => line.trim() === 'Supplier reference: ' + ref)) {
      throw new Error('Nexvia did not retain the supplier reference in PO Notes. Review the notes before retrying.');
    }
  }

  async function setPoNotesReference(ref) {
    const input = poNotesBox();
    const tag = 'Supplier reference: ' + ref;
    if (input.value.split(/\r?\n/).some((line) => line.trim() === tag)) return;
    const value = input.value + (input.value && !/\n$/.test(input.value) ? '\n' : '') + tag;
    if (input.maxLength > 0 && value.length > input.maxLength) throw new Error('The supplier reference would exceed the PO Notes length limit. Review the existing notes first.');
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.blur();
    await sleep(100);
    if (poNotesBox().value !== value) throw new Error('Nexvia did not retain the supplier reference in PO Notes. Review the notes before retrying.');
    log('Supplier reference added to PO Notes.');
  }

  async function pushToNexvia(items) {
    const ref = checkSupplierRef();
    if (!ref) return 0;
    const acct = checkAcct();
    if (!acct) return 0;
    const pending = validationError();
    if (pending) { log('Nexvia is showing "' + pending + '" on an existing row. Fix or delete that row first.'); return 0; }
    const start = Math.max(1, parseInt($('qstart').value, 10) || 1);
    const incoming=items.slice(start-1).map(it=>({...it,supplierRef:it.supplierRef||ref,amount:r2(it.quantity*it.unitCost)}));
    const comparison=compareAppendInvoice(incoming,readPoLines());
    if(comparison.some(r=>r.status==='conflict')){log('An invoice reference/product already exists with different values. Review it before adding; no PO changes were made.');toast('Review the duplicate invoice reference first',false);return 0;}
    const refs=[...new Set(incoming.map(it=>it.supplierRef))];
    await setBatchNotes(refs);
    let ok = 0, skipped=0;
    const candidates=comparison.filter(r=>r.inv);
    for (let offset=0;offset<incoming.length;offset++) {
      const i=start-1+offset,it=incoming[offset];
      if(candidates[offset].status==='same'){skipped++;$('qstart').value=i+2;continue;}
      log(`Line ${i + 1}/${items.length}: ${it.description.slice(0, 40)}... [${it.supplierRef}]`);
      try {
        const identity=await fillNewRow(it, acct, it.supplierRef);
        await verifyPoLine(identity,it);
        ok++;
        $('qstart').value = i + 2;
      } catch (e) {
        log('ERROR: ' + e.message + `\nFix/delete that row, then click Add lines again (resumes at line ${i + 1}).`);
        toast(`✕ Import stopped at line ${i + 1} - see the log`, false);
        return 0;
      }
    }
    if(skipped)log('Skipped '+skipped+' line(s) already on this PO with the same supplier reference and values.');
    refs.forEach(verifyPoNotesReference);
    $('qstart').value = 1;
    log(`Done - ${ok} line(s) added. Check totals, then Create.`);
    toast(`✓ Import complete - ${ok} line(s) added. Check totals, then click Create.`);
    return ok;
  }

  // ---------- UPDATE PO FROM INVOICE ----------
  const codeOf = (d) => (String(d || '').trim().replace(/^(\S*[-/])\s+(?=\d)/, '$1').split(/\s+/)[0] || '')
    .replace(/[^A-Za-z0-9.\-]/g, '').toUpperCase();
  const parenOf = (d) => { const m = String(d || '').match(/\(([A-Za-z0-9.\-]+)\)/); return m ? m[1].toUpperCase() : ''; };

  function readPoLines() {
    return rowEls().map((row) => {
      return {
        row,
        uid: row.getAttribute('data-uid') || '',
        description: cellText(row, CFG.cols.description),
        quantity: readNumber(row, CFG.cols.quantity),
        unitCost: readNumber(row, CFG.cols.unitCost),
        amount: readNumber(row, CFG.cols.amount),
        acct: cellText(row, CFG.cols.acct),
        supplierRef: cellText(row, CFG.cols.supplierRef),
        breakdown: cellText(row, CFG.cols.breakdown),
        tax: cellText(row, CFG.cols.tax),
      };
    }).filter((l) => l.description);
  }

  let autoInvoiceBreakdown = null;
  let autoInvoiceAccount = null;
  let invoiceAccounts = [];

  function existingPoValues(po, field) {
    const unique = new Map();
    po.forEach((line) => {
      const value = String(line[field] ?? '').replace(/\s+/g, ' ').trim();
      if (!value || /^[-–—]+$/.test(value) || /^(please\s+)?select\b/i.test(value)) return;
      const key = value.toLowerCase();
      if (!unique.has(key)) unique.set(key, value);
    });
    return [...unique.values()];
  }

  function existingBreakdownTypes(po) {
    return existingPoValues(po, 'breakdown');
  }

  function syncInvoiceAccount(po, reset = false) {
    invoiceAccounts = existingPoValues(po, 'acct');
    const field = $('qacct');
    // Prefer this PO's account over any value remembered from a different PO.
    if (reset || field.value.trim() === autoInvoiceAccount) {
      field.value = invoiceAccounts.length === 1 ? invoiceAccounts[0] : '';
      autoInvoiceAccount = field.value;
      field.style.borderColor = '';
    }
    const chosen = field.value.trim();
    $('qaccthint').textContent = chosen
      ? (chosen === autoInvoiceAccount ? 'Using existing Acct#: ' : 'Using your selected Acct#: ') + chosen
      : invoiceAccounts.length > 1
        ? 'This PO uses multiple accounts. Choose one from the account list for new invoice lines.'
        : 'No Acct# found on existing lines. Choose an account for new invoice lines.';
    return chosen;
  }

  function syncInvoiceBreakdown(po, reset = false) {
    const types = existingBreakdownTypes(po);
    const field = $('qbd');
    // A saved value from another PO must not override this PO's existing type.
    // Keep a manual override entered after detection; refresh automatic choices.
    if (reset || field.value.trim() === autoInvoiceBreakdown) {
      field.value = types.length === 1 ? types[0] : '';
      autoInvoiceBreakdown = field.value;
      field.style.borderColor = '';
    }
    const list = $('qbdoptions');
    list.replaceChildren();
    types.forEach((value) => {
      const option = document.createElement('option');
      option.value = value;
      list.appendChild(option);
    });
    const chosen = field.value.trim();
    $('qbdhint').textContent = chosen
      ? (chosen === autoInvoiceBreakdown ? 'Using existing Breakdown Type: ' : 'Using your selected Breakdown Type: ') + chosen
      : types.length > 1
        ? 'This PO uses multiple Breakdown Types. Choose one from the suggestions for new invoice lines.'
        : 'No Breakdown Type found on existing lines. Enter one for new invoice lines.';
    return chosen;
  }

  function compareInvoice(inv, po) {
    const used = new Set();
    const out = [];
    inv.forEach((it) => {
      const c = codeOf(it.description), p = parenOf(it.description);
      const free = (l) => !used.has(l);
      let m = po.find((l) => free(l) && c && codeOf(l.description) === c &&
        (!p || !parenOf(l.description) || parenOf(l.description) === p));
      if (!m && p) m = po.find((l) => free(l) && parenOf(l.description) === p);
      if (!m) m = po.find((l) => free(l) && l.description.toLowerCase() === it.description.toLowerCase());
      const invAmt = !isNaN(it.amount) ? it.amount : r2(it.quantity * it.unitCost);
      if (m) {
        used.add(m);
        const same = poNumbersMatch(m, {quantity:it.quantity,unitCost:unitFor(it,invAmt),amount:invAmt}) && (!it.tax || normalizedText(m.tax) === normalizedText(it.tax));
        out.push({ status: same ? 'same' : 'changed', inv: it, po: m, invAmt, apply: !same });
      } else {
        out.push({ status: 'new', inv: it, invAmt, apply: true });
      }
    });
    po.filter((l) => !used.has(l)).forEach((l) => out.push({ status: 'missing', po: l, apply: true }));
    return out;
  }

  // Invoice additions never overwrite lines belonging to another invoice.
  // Reference + product + values identify a previously imported line.
  function compareAppendInvoice(inv, po) {
    const used=new Set(),out=[];
    // Repeated Capral SKUs are separate source order items. Keep their stable
    // item markers distinct when resuming a partially imported order.
    const orderItem=line=>String(line.description||'').trim().match(/\(Capral order item (\d+)\)$/i)?.[1];
    const sameProduct=(a,b)=>{
      // K1 service headings repeat across jobs; they are not product codes.
      if(a.documentMetadata?.supplier==='K1 Auto Motors')return normalizedText(a.description)===normalizedText(b.description);
      const first=orderItem(a),second=orderItem(b);
      if(first&&second)return first===second;
      return normalizedText(a.description)===normalizedText(b.description)||
        (codeOf(a.description)&&/[0-9./-]/.test(codeOf(a.description))&&codeOf(a.description)===codeOf(b.description)&&
        (!parenOf(a.description)||!parenOf(b.description)||parenOf(a.description)===parenOf(b.description)));
    };
    for(const it of inv){
      const invAmt=Number.isFinite(it.amount)?it.amount:r2(it.quantity*it.unitCost);
      const candidates=po.filter(line=>!used.has(line)&&it.supplierRef&&normalizedText(line.supplierRef)===normalizedText(it.supplierRef)&&sameProduct(it,line));
      const equal=line=>normalizedText(line.description)===normalizedText(it.description)&&
        poNumbersMatch(line,{quantity:it.quantity,unitCost:unitFor(it,invAmt),amount:invAmt})&&(!it.tax||normalizedText(line.tax)===normalizedText(it.tax));
      const exact=candidates.find(equal),match=exact||candidates[0];
      if(match){used.add(match);out.push({status:exact?'same':'conflict',inv:it,po:match,invAmt,apply:false,append:true});}
      else out.push({status:'new',inv:it,invAmt,apply:true,append:true});
    }
    po.filter(line=>!used.has(line)).forEach(line=>out.push({status:'keep',po:line,apply:false,append:true}));
    return out;
  }

  // Unit cost that gives the invoice amount exactly (handles discounts / rounding)
  const unitFor = (inv, amt) => (cents(r2(inv.quantity * inv.unitCost), amt) || !inv.quantity)
    ? inv.unitCost : +(amt / inv.quantity).toFixed(4);

  const poTotal = () => r2(readPoLines().reduce((s, l) => s + (isNaN(l.amount) ? 0 : l.amount), 0));

  function plannedPoLines(rows, original, supplierRef) {
    const plan = original.map((line) => ({ identity: line, values: { ...line }, addition: false }));
    for (const change of rows.filter((r) => r.apply && ['changed', 'new', 'missing'].includes(r.status))) {
      if (change.status === 'new') {
        plan.push({ source: change, addition: true, identity: null,
          values: { ...change.inv, supplierRef:change.inv.supplierRef||supplierRef, unitCost: unitFor(change.inv, change.invAmt), amount: change.invAmt } });
        continue;
      }
      let index = plan.findIndex((entry) => entry.identity &&
        (change.po.uid ? entry.identity.uid === change.po.uid : entry.identity.row === change.po.row));
      if (index < 0 && !change.po.uid) {
        const matches = plan.map((entry, i) => ({ entry, i })).filter(({ entry }) =>
          entry.identity && entry.identity.description === change.po.description);
        if (matches.length === 1) index = matches[0].i;
      }
      if (index < 0) throw new Error('A selected PO line no longer matches the comparison. Compare again.');
      if (change.status === 'missing') plan.splice(index, 1);
      else plan[index].values = { ...plan[index].values, supplierRef:change.inv.supplierRef||supplierRef, quantity: change.inv.quantity,
        unitCost: unitFor(change.inv, change.invAmt), amount: change.invAmt,
        ...(change.inv.tax ? {tax:change.inv.tax} : {}) };
    }
    return plan;
  }

  function finalPoDifference(plan) {
    const actual = readPoLines();
    const unused = [...actual];
    const missing = [];
    const sameNumber = (header, a, b) => (Number.isNaN(a) && Number.isNaN(b)) || numberMatches(header, a, b);
    const sameContent = (line, values) => {
      const normalize = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const code = codeOf(values.description);
      const sameProduct = normalize(line.description) === normalize(values.description) ||
        (code && code === codeOf(line.description) &&
          (!parenOf(values.description) || !parenOf(line.description) || parenOf(values.description) === parenOf(line.description)));
      return sameProduct && (!values.tax || normalize(line.tax) === normalize(values.tax)) && (!values.breakdown || normalize(line.breakdown) === normalize(values.breakdown)) &&
        (values.supplierRef === undefined || line.supplierRef === values.supplierRef) &&
        sameNumber(CFG.cols.quantity, line.quantity, values.quantity) &&
        (sameNumber(CFG.cols.unitCost, line.unitCost, values.unitCost) || poNumbersMatch(line, values)) &&
        sameNumber(CFG.cols.amount, line.amount, values.amount);
    };
    for (const entry of plan) {
      let index = unused.findIndex((line) => entry.identity && entry.identity.uid && line.uid === entry.identity.uid && sameContent(line, entry.values));
      if (index < 0) index = unused.findIndex((line) => sameContent(line, entry.values));
      if (index < 0) missing.push(entry); else unused.splice(index, 1);
    }
    const total = (lines) => r2(lines.reduce((sum, line) => sum + (Number.isFinite(line.amount) ? line.amount : 0), 0));
    const expectedTotal = total(plan.map((entry) => entry.values));
    const actualTotal = total(actual);
    return { actual, missing, extra: unused, expectedTotal, actualTotal,
      ok: !missing.length && !unused.length && cents(expectedTotal, actualTotal) };
  }

  async function checkFinalPo(plan) {
    let difference;
    let stable = 0;
    for (let i = 0; i < 10; i++) {
      difference = finalPoDifference(plan);
      if (difference.ok) { if (++stable >= 3) return difference; }
      else stable = 0;
      await sleep(200);
    }
    return difference;
  }

  async function finishInvoiceChanges(plan, acct) {
    let difference = await checkFinalPo(plan);
    const actuallyAbsent = (entry) => {
      const grid = kendoGridFor(gridRoot()) || (entry.identity && kGrid(entry.identity.row));
      const uid = entry.identity && entry.identity.uid;
      // An off-screen/virtualized row may still be present in the data source.
      // Never restore a second copy while the original model still exists.
      return !(uid && grid && grid.dataSource && grid.dataSource.getByUid && grid.dataSource.getByUid(uid));
    };
    if (!difference.ok && !difference.extra.length && difference.missing.length &&
        difference.missing.every((entry) => entry.addition && actuallyAbsent(entry)) && (difference.actual.length || gridRoot())) {
      // A deletion/redraw may discard the final pending addition. Restore only
      // missing selected additions, once, after all deletions have finished.
      for (const entry of difference.missing) {
        log(`Final check: restoring missing new line ${codeOf(entry.values.description)} ($${entry.values.amount.toFixed(2)}).`);
        entry.identity = await fillNewRow(entry.values, acct, entry.values.supplierRef || '', true);
        await verifyPoLine(entry.identity, entry.values);
      }
      difference = await checkFinalPo(plan);
    }
    if (!difference.ok) {
      const missing = difference.missing.map((entry) => codeOf(entry.values.description)).join(', ') || 'none';
      const extra = difference.extra.map((line) => codeOf(line.description)).join(', ') || 'none';
      throw new Error(`Final PO check failed: expected ${plan.length} line(s), $${difference.expectedTotal.toFixed(2)} ex GST; found ${difference.actual.length}, $${difference.actualTotal.toFixed(2)}. Missing/incorrect: ${missing}. Unexpected/incorrect: ${extra}. Review the PO and compare again.`);
    }
    log(`Final check passed: ${plan.length} line(s), $${difference.actualTotal.toFixed(2)} ex GST.`);
    return difference.actualTotal;
  }

  // Prefer Kendo's stable row identity, especially when descriptions are repeated.
  function resolvePoLine(original) {
    const lines = readPoLines();
    if (original.uid) return lines.find((l) => l.uid === original.uid) || null;
    const sameRow = lines.find((l) => l.row === original.row);
    if (sameRow) return sameRow;
    const matches = lines.filter((l) => l.description === original.description);
    if (matches.length > 1) throw new Error('Multiple PO lines have this description. Compare again before applying changes.');
    return matches[0] || null;
  }

  async function deletePoLine(original) {
    const current = resolvePoLine(original);
    if (!current) throw new Error('PO line not found any more. Compare again before deleting.');
    const row = current.row;
    const g = kGrid(row) || kendoGridFor(gridRoot());
    const model = g && g.dataItem ? g.dataItem(row) : null;
    const uid = current.uid || (model && model.uid);
    if (g && typeof g.removeRow === 'function' && model && uid && g.dataSource &&
        typeof g.dataSource.getByUid === 'function') {
      // Use the grid command so Nexvia's own destroy/confirmation events still run.
      g.removeRow(window.jQuery(row));
      for (let i = 0; i < 50; i++) {
        await sleep(200);
        if (!g.dataSource.getByUid(uid)) {
          const err = validationError();
          if (err) throw new Error('Nexvia says: ' + err);
          return;
        }
      }
      throw new Error('Deletion was cancelled or Nexvia did not remove the line. Check the PO, then compare again.');
    }
    // Non-Kendo fallback: only use an explicit delete/remove control in this row.
    const button = [...row.querySelectorAll('a, button, [role=button]')].find((el) =>
      el.offsetParent && (el.matches('.k-grid-delete, .k-grid-remove, [data-command="destroy"]') ||
        [el.getAttribute('title'), el.getAttribute('aria-label'), el.textContent]
          .some((s) => /^(delete|remove)(\s+(this\s+)?(line|row|item))?$/i.test(String(s || '').trim()))));
    if (!button) throw new Error('No supported delete control found for this PO line. Delete it manually in Nexvia.');
    fire(button);
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      if (!resolvePoLine(original)) {
        const err = validationError();
        if (err) throw new Error('Nexvia says: ' + err);
        return;
      }
    }
    throw new Error('Deletion was cancelled or Nexvia did not remove the line. Check the PO, then compare again.');
  }

  async function confirmDeletions(deletions) {
    const dialog = $('qdelete');
    $('qdeleteTitle').textContent = `Delete ${deletions.length} PO line${deletions.length === 1 ? '' : 's'}?`;
    $('qdeleteList').replaceChildren(...deletions.map((r) => {
      const li = document.createElement('li');
      li.textContent = r.po.description;
      return li;
    }));
    const cancel = $('qdeleteCancel'), apply = $('qdeleteApply');
    // runBusy disables the rest of the panel while this decision is pending.
    cancel.disabled = apply.disabled = false;
    apply.textContent = `Apply changes & delete ${deletions.length} line${deletions.length === 1 ? '' : 's'}`;
    dialog.returnValue = '';
    dialog.onkeydown = (e) => { if (e.key === 'Escape') e.stopPropagation(); };
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => {
        cancel.disabled = apply.disabled = true;
        resolve(dialog.returnValue === 'apply');
        setTimeout(() => { if (!$('qapply').disabled) $('qapply').focus(); }, 0);
      }, { once: true });
      cancel.onclick = () => dialog.close('cancel');
      apply.onclick = () => dialog.close('apply');
      dialog.showModal();
    });
  }

  function requireFreshInvoiceComparison() {
    cmp = [];
    $('qapply').style.display = 'none';
    $('qcmp').style.display = 'none';
    $('qhint').textContent = 'Review any unfinished row in Nexvia, then click Compare with PO again.';
    $('qhint').style.display = 'block';
  }

  async function applyInvoice(rows) {
    if(rows.some(r=>r.status==='conflict')){log('An invoice reference/product is already on this PO with different values. Review that invoice before adding; no PO changes were made.');toast('Review the duplicate invoice reference first',false);return false;}
    const todo = rows.filter((r) => r.apply && ['changed', 'new', 'missing'].includes(r.status));
    if (!todo.length) { toast('Nothing ticked to change', false); return false; }
    if(rows.some(r=>r.append)){
      const incoming=rows.filter(r=>r.inv),fresh=compareAppendInvoice(incoming.map(r=>r.inv),readPoLines()).filter(r=>r.inv);
      if(fresh.some(r=>r.status==='conflict')||incoming.some((r,index)=>r.apply&&r.status==='new'&&fresh[index].status!=='new')){
        log('The PO has changed since the invoice-addition preview. Compare with PO again before applying. No PO changes were made.');requireFreshInvoiceComparison();return false;
      }
    }
    const ref = checkSupplierRef();
    if (!ref) return false;
    let acct = '';
    if (todo.some((r) => r.status === 'new')) {
      const po = readPoLines();
      syncInvoiceAccount(po, autoInvoiceAccount === null);
      syncInvoiceBreakdown(po, autoInvoiceBreakdown === null);
      acct = checkAcct(); if (!acct) return false;
      if (!$('qbd').value.trim()) {
        $('qbd').focus(); $('qbd').style.borderColor = '#c0392b';
        log('Could not select a single Breakdown Type automatically. Choose one for the new invoice lines.');
        toast('Choose a Breakdown Type for the new invoice lines', false);
        return false;
      }
      $('qbd').style.borderColor = '';
    }
    const pending = validationError();
    if (pending) { log('Fix the existing Nexvia validation error first: ' + pending); requireFreshInvoiceComparison(); return false; }
    // Recheck after the asynchronous confirmation as well as before opening it.
    const comparisonValid = () => {
      for (const r of todo.filter((r) => r.po)) {
        let current;
        try { current = resolvePoLine(r.po); } catch (e) { log(e.message); return false; }
        const unchanged = (a, b) => (isNaN(a) && isNaN(b)) || cents(a, b);
        if (!current || current.description !== r.po.description ||
            !unchanged(current.quantity, r.po.quantity) || !unchanged(current.unitCost, r.po.unitCost) ||
            !unchanged(current.amount, r.po.amount) || (r.inv?.tax && normalizedText(current.tax) !== normalizedText(r.po.tax))) {
          log('The PO has changed since comparison. Click Compare with PO again before applying changes.');
          toast('PO changed - compare again first', false);
          return false;
        }
      }
      return true;
    };
    if (!comparisonValid()) { requireFreshInvoiceComparison(); return false; }
    const deletions = todo.filter((r) => r.status === 'missing');
    if (deletions.length) {
      if (!(await confirmDeletions(deletions))) return false;
      if (!comparisonValid()) { requireFreshInvoiceComparison(); return false; }
      const error = validationError();
      if (error) { log('Fix the existing Nexvia validation error first: ' + error); requireFreshInvoiceComparison(); return false; }
    }
    const original = readPoLines();
    let plan;
    try { plan = plannedPoLines(rows, original, ref); }
    catch (e) { log(e.message); requireFreshInvoiceComparison(); toast('PO changed - compare again first', false); return false; }
    const refs=[...new Set(todo.filter(r=>r.inv).map(r=>r.inv.supplierRef||ref))];
    if(!refs.length)refs.push(ref);
    await setBatchNotes(refs);
    const before = r2(original.reduce((sum, line) => sum + (Number.isFinite(line.amount) ? line.amount : 0), 0));
    let upd = 0, add = 0, removed = 0;
    // Delete last, after the selected updates and additions have succeeded.
    const ordered = [...todo.filter((r) => r.status !== 'missing'), ...deletions];
    for (const r of ordered) {
      const it = r.inv;
      const lineRef=it?.supplierRef||ref;
      try {
        if (r.status === 'changed') {
          const findRow = () => (resolvePoLine(r.po) || {}).row;
          let row = findRow();
          if (!row) throw new Error('PO line not found any more');
          log(`Update: ${it.description.slice(0, 40)}... qty ${r.po.quantity}→${it.quantity}, amount ${r.po.amount}→${r.invAmt}`);
          await setSupplierReference(row, lineRef);
          row = findRow() || row;
          if (it.tax && normalizedText(cellText(row, CFG.cols.tax)) !== normalizedText(it.tax)) {
            if (!(await editCell(row, CFG.cols.tax, it.tax))) throw new Error('Tax: no option matching '+it.tax);
            row = findRow() || row;
          }
          await setNumber(row, CFG.cols.quantity, it.quantity);
          row = findRow() || row;
          await setNumber(row, CFG.cols.unitCost, unitFor(it, r.invAmt));
          row = findRow() || row;
          await setNumber(row, CFG.cols.amount, r.invAmt);
          row = findRow() || row;
          await saveRow(row);
          verifySupplierReference(findRow() || row, lineRef);
          await verifyPoLine(r.po, { quantity: it.quantity, unitCost: unitFor(it, r.invAmt), amount: r.invAmt, tax:it.tax });
          upd++;
        } else if (r.status === 'new') {
          log(`Add: ${it.description.slice(0, 40)}...`);
          const expected = { ...it, supplierRef:lineRef, unitCost: unitFor(it, r.invAmt), amount: r.invAmt };
          const identity = await fillNewRow(expected, acct, lineRef, true);
          await verifyPoLine(identity, expected);
          const entry = plan.find((entry) => entry.source === r);
          entry.identity = identity;
          entry.values.breakdown = identity.breakdown;
          add++;
        } else {
          log(`Delete: ${r.po.description.slice(0, 40)}...`);
          await deletePoLine(r.po);
          removed++;
        }
      } catch (e) {
        log('ERROR: ' + e.message + `\nStopped after ${upd} updated, ${add} added, ${removed} deleted. Review the PO and compare again before retrying.`);
        requireFreshInvoiceComparison();
        toast('✕ Update stopped - review the PO and compare again', false);
        return false;
      }
    }
    let after;
    try { after = await finishInvoiceChanges(plan, acct); refs.forEach(verifyPoNotesReference); }
    catch (e) {
      log('ERROR: ' + e.message + `\nFinal result not confirmed after ${upd} updates, ${add} additions, ${removed} deletions. Do not retry without comparing again.`);
      requireFreshInvoiceComparison();
      toast('✕ PO update incomplete - final line/total check failed; see the log', false);
      return false;
    }
    const money = (v) => '$' + v.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    log(`Done - ${upd} updated, ${add} added, ${removed} deleted. PO total ${money(before)} → ${money(after)}. Click Save in Nexvia.`);
    toast(`✓ PO updated - ${upd} changed, ${add} added, ${removed} deleted. Total ${money(before)} → ${money(after)}. Click Save.`);
    return true;
  }

  function nasEndpoint(value) {
    let url;try{url=new URL(value);}catch{throw new Error('Enter your HTTPS NAS service URL.');}
    if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!['/','/extract'].includes(url.pathname))throw new Error('Use an HTTPS NAS service URL, without credentials or query parameters. Existing /extract URLs are also accepted.');
    return url.href;
  }

  // Save once through Nexvia's own toolbar. Never infer success from a click.
  const PO_SAVE_KEY='qpoSaveAttemptV1';
  let poSaveAttempt=null;
  let poSaveRestoreUnsafe=false;
  let existingPoAppendSave=null;
  const poSaveVisible=el=>!!el&&!el.closest?.('#qpoRoot,[hidden],[aria-hidden="true"]')&&(!el.getClientRects||el.getClientRects().length>0);
  function poWorkflowScope() {
    const details=gatherPoPageDetails();
    return {url:String(location.pathname||'')+String(location.search||''),job:details.job||'',supplier:details.supplier||''};
  }
  function preflightPoWorkflow() {
    existingPoAppendSave=null;
    if(!$('qpoautosave')?.checked)return;
    if(poSaveRestoreUnsafe)throw Error('The previous save guard could not be read. Check Nexvia before retrying; no lines were added.');
    if(!poSaveAttempt)return;
    const details=gatherPoPageDetails(),scope=poWorkflowScope();
    const newHeading=[...document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"],.page-title,.page-header,.content-header')]
      .some(el=>poSaveVisible(el)&&/^New Purchase Order\s*[-–—:]/i.test((el.textContent||'').trim()));
    // Nexvia's actual project add route is positive new-form evidence even
    // when its title is outside a semantic heading or is clipped by a toolbar.
    const addRoute=/^\/staff\/project-purchase-order-add\/\d+\/?$/i.test(String(location.pathname||''));
    let createControl=false;
    if(addRoute){try{createControl=/^Create /i.test(findPoSaveControl().action);}catch{}}
    const emptyNew=(newHeading||addRoute&&createControl)&&!details.poNumber&&readPoLines().length===0;
    const previousConfirmed=!!poSaveAttempt.createdPoNumber&&poSaveAttempt.outcome==='number-collected';
    const previousScope=poSaveAttempt.scope;
    const differentPage=previousScope&&previousScope.url!==scope.url;
    const differentJob=previousScope?.job&&scope.job&&normalizedText(previousScope.job)!==normalizedText(scope.job);
    const previousRefs=(poSaveAttempt.rows||[]).map(row=>normalizedText(row.supplierRef));
    const reviewed=mode==='new'?items:cmp.filter(r=>r.inv).map(r=>r.inv);
    const currentRefs=[...new Set(reviewed.map(i=>normalizedText(i.supplierRef||$('qref')?.value||'')))];
    const differentDocument=addRoute&&createControl&&previousRefs.length>0&&currentRefs.length>0&&
      previousRefs.every(Boolean)&&currentRefs.every(Boolean)&&currentRefs.every(ref=>!previousRefs.includes(ref));
    // Only retire the guard before any writes on an explicitly empty new PO.
    // An uncertain retry on the same form must never cause a second Create.
    if(emptyNew&&(previousConfirmed||differentPage||differentJob||differentDocument)){
      persistPoSaveAttempt(null);poSaveAttempt=null;
      poSaveStatus('New empty PO detected. The previous PO save guard was retired.');
      return;
    }
    if(prepareExistingPoAppendSave(details,scope)){
      poSaveStatus('Existing PO '+details.poNumber+': reviewed new invoice lines may be added, then saved once with Continue Editing.');
      return;
    }
    throw Error('An earlier automatic save is recorded for this PO or could not be distinguished from it. No lines were added. Collect its Order Number before retrying; do not create it twice.');
  }
  function poSaveRows(lines=readPoLines()) {
    if(!lines.length||lines.some(i=>!i.description||!Number.isFinite(i.quantity)||!Number.isFinite(i.unitCost)||!Number.isFinite(i.amount)))throw Error('PO rows are incomplete. Save manually after reviewing Nexvia.');
    return lines.map(i=>({description:i.description,quantity:i.quantity,unitCost:i.unitCost,amount:i.amount,acct:i.acct||'',tax:i.tax||'',supplierRef:i.supplierRef||'',breakdown:i.breakdown||''}));
  }
  function samePoSaveRows(expected,actual) {
    const remaining=[...actual];
    for(const wanted of expected){
      const index=remaining.findIndex(i=>['description','acct','tax','supplierRef','breakdown'].every(k=>normalizedText(i[k])===normalizedText(wanted[k]))&&poNumbersMatch(i,wanted));
      if(index<0)return false;remaining.splice(index,1);
    }
    return remaining.length===0;
  }
  // A retained attempt protects its own payload. A reviewed addition to a
  // numbered, saved PO is a separate update, never another Create. Keep the
  // old guard until the exact appended result has its next guard persisted.
  function prepareExistingPoAppendSave(details,scope) {
    if(mode!=='inv'||$('qinvoiceAction')?.value!=='append'||!details.poNumber||validationError())return false;
    const prior=poSaveAttempt;
    const knownUpdate=!!prior.beforeNumber&&/^(?:Save|Update) and Continue Editing$/i.test(prior.action||'');
    const knownCreation=!prior.beforeNumber&&!!prior.createdPoNumber&&prior.outcome==='number-collected'&&/^Create and Continue Editing$/i.test(prior.action||'');
    if(prior.origin!==location.origin||!knownUpdate&&!knownCreation)return false;
    let control;try{control=findPoSaveControl();}catch{return false;}
    if(!/^(?:Save|Update) and Continue Editing$/i.test(control.action))return false;
    const incoming=cmp.filter(r=>r.inv),selected=incoming.filter(r=>r.apply);
    if(!selected.length||cmp.some(r=>r.status==='conflict'||r.apply&&r.status!=='new')||incoming.some(r=>!r.append))return false;
    const original=poSaveRows(),fallback=$('qref')?.value.trim()||'';
    const source=incoming.map(r=>({...r.inv,supplierRef:r.inv.supplierRef||fallback}));
    if(source.some(i=>!i.supplierRef))return false;
    const fresh=compareAppendInvoice(source,original).filter(r=>r.inv);
    if(fresh.some(r=>r.status==='conflict')||incoming.some((r,index)=>r.apply&&fresh[index].status!=='new'))return false;
    const acct=$('qacct')?.value.trim()||'',breakdown=$('qbd')?.value.trim()||'';
    if(!acct||!breakdown)throw Error('Choose an account and Breakdown Type for the new invoice lines before adding them.');
    const additions=fresh.filter((r,index)=>incoming[index].apply).map(r=>({...r.inv,
      unitCost:unitFor(r.inv,r.invAmt),amount:r.invAmt,acct,breakdown,tax:r.inv.tax||$('qtaxv')?.value.trim()||'GST Applied'}));
    const expected=poSaveRows([...original,...additions]);
    // A reload may show the old server rows while the previous update's result
    // is still uncertain. Do not send that same attempted payload again.
    if((prior.beforeNumber||prior.createdPoNumber)===details.poNumber&&samePoSaveRows(prior.rows,expected))return false;
    existingPoAppendSave={prior,origin:location.origin,number:details.poNumber,scope:{...scope},expected};
    return true;
  }
  function verifyExistingPoAppendSave(workflow) {
    const details=gatherPoPageDetails(),scope=poWorkflowScope();
    if(!workflow||workflow!==existingPoAppendSave||workflow.prior!==poSaveAttempt||workflow.origin!==location.origin||
      details.poNumber!==workflow.number||scope.url!==workflow.scope.url||
      ['job','supplier'].some(key=>workflow.scope[key]&&normalizedText(scope[key])!==normalizedText(workflow.scope[key]))||
      validationError()||!samePoSaveRows(workflow.expected,poSaveRows())||
      !/^(?:Save|Update) and Continue Editing$/i.test(findPoSaveControl().action)){
      throw Error('The existing PO or its reviewed invoice additions changed before saving. No automatic save was attempted. Compare with PO again.');
    }
  }
  function poSaveControlLabel(el) {
    let value='';
    if(el.tagName==='INPUT')value=el.value||'';
    else{
      try{const copy=el.cloneNode(true);copy.querySelectorAll('i,svg,[aria-hidden="true"],.glyphicon,.fa,.fas,.far').forEach(node=>node.remove());value=copy.textContent||'';}catch{value=el.textContent||'';}
      if(!value.trim())value=el.getAttribute('aria-label')||el.getAttribute('title')||'';
    }
    return String(value).replace(/[\u200b-\u200d\ufeff]/g,'').replace(/\s*&\s*/g,' and ').replace(/\s+/g,' ').trim();
  }
  function poSaveControlEnabled(el) {
    return poUploadElementVisible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&!el.closest?.('.disabled,.k-disabled,.k-state-disabled,[inert]');
  }
  function poSaveControlSpec(el) {
    const form=el.form||el.closest?.('form')||null,inline=el.getAttribute('onclick')||'';
    const type=String(el.type||el.getAttribute('type')||(el.tagName==='BUTTON'?'submit':'')).toLowerCase();
    return{form,inline,type,action:poSaveControlLabel(el).toLowerCase(),tag:el.tagName,
      native:!!form&&(['BUTTON','INPUT'].includes(el.tagName))&&type==='submit'&&!inline,
      settings:JSON.stringify([['name','value','formaction','formmethod','formtarget','formnovalidate'].map(k=>el.getAttribute(k)||''),Array.from(el.attributes||[]).filter(a=>a.name.startsWith('data-')).map(a=>[a.name,a.value]).sort()]),href:el.getAttribute('href')||''};
  }
  function poEquivalentSaveControls(a,b) {
    const x=poSaveControlSpec(a),y=poSaveControlSpec(b);if(x.action!==y.action)return false;
    if(x.native&&y.native)return x.form===y.form&&x.settings===y.settings;
    if(x.inline&&x.inline===y.inline&&x.tag===y.tag&&x.href===y.href&&x.settings===y.settings){
      // Sticky/footer copies may sit outside the form. Equivalent explicit
      // global handlers are safe to deduplicate; context-dependent handlers are not.
      return !(/\b(?:this|event|currentTarget|target)\b/.test(x.inline));
    }
    return false;
  }
  function poSaveControlCandidates(doc=document) {
    const allowed=/^(Create|Save|Update) and Continue Editing$/i;
    let controls=[...doc.querySelectorAll('button,a,input[type=submit],input[type=button],[role=button]')].filter(poSaveControlEnabled).filter(el=>allowed.test(poSaveControlLabel(el)));
    // A nested icon/span with role=button may duplicate its native control.
    const native=el=>['BUTTON','A','INPUT'].includes(el.tagName);
    controls=controls.filter(el=>native(el)||!controls.some(other=>native(other)&&(other.contains?.(el)||el.contains?.(other))));
    return controls;
  }
  function diagnosePoSaveControls(doc=document) {
    const nodes=[...doc.querySelectorAll('button,a,input[type=submit],input[type=button],[role=button]')].filter(el=>!el.closest?.('#qpoRoot')).filter(el=>/\b(?:create|save|update|continue)\b/i.test(poSaveControlLabel(el))).slice(0,30);
    const matched=poSaveControlCandidates(doc);
    // Do not print URLs, inline handler code or form data: those can contain credentials.
    const report=nodes.map((el,index)=>{const spec=poSaveControlSpec(el);return{index,tag:el.tagName,label:poSaveControlLabel(el).slice(0,120),visible:!!poUploadElementVisible(el),enabled:!!poSaveControlEnabled(el),classes:String(el.className||'').slice(0,120),type:spec.type,hasForm:!!spec.form,hasInlineHandler:!!spec.inline,continuationMatch:matched.includes(el),equivalentTo:matched.map((other,n)=>other!==el&&poEquivalentSaveControls(el,other)?n:null).filter(n=>n!==null)};});
    log('Save control check v2.52 (read-only): '+JSON.stringify({continuationMatches:matched.length,controls:report}));
    return report;
  }
  function findPoSaveControl(doc=document) {
    const controls=poSaveControlCandidates(doc);
    if(controls.length&&controls.every(el=>el===controls[0]||poEquivalentSaveControls(controls[0],el))){
      if(controls.length>1)log('Found '+controls.length+' equivalent continuation toolbar controls; using one once.');
      return{element:controls[0],action:poSaveControlLabel(controls[0])};
    }
    try{diagnosePoSaveControls(doc);}catch(error){log('Save control diagnostics could not finish: '+error.message);}
    throw Error('Could not identify one enabled Create/Save and Continue Editing action ('+controls.length+' candidate(s)). No automatic save was attempted. Use Check save controls and send its log.');
  }
  function poUploadElementVisible(el) {
    if(!poSaveVisible(el))return false;
    // Bootstrap .fade keeps its layout box at opacity 0. getClientRects alone
    // therefore cannot distinguish this idle uploader from an active upload.
    for(let current=el;current;current=current.parentElement){
      let style=null;
      try{
        const reader=current.ownerDocument?.defaultView?.getComputedStyle;
        style=reader?reader.call(current.ownerDocument.defaultView,current):typeof getComputedStyle==='function'?getComputedStyle(current):null;
      }catch{}
      if(style&&(style.display==='none'||['hidden','collapse'].includes(style.visibility)||style.opacity!==''&&style.opacity!=null&&Number(style.opacity)===0))return false;
      if(!style){
        const classes=String(current.className?.baseVal||current.className||'').split(/\s+/);
        if(classes.includes('fade')&&!classes.includes('in')&&!classes.includes('show'))return false;
      }
      if(['BODY','HTML'].includes(current.tagName))break;
    }
    return true;
  }

  function uploadedPoFiles(files,doc=document) {
    if(!files.length)return true;
    const names=files.map(f=>f.name);
    if(new Set(names).size!==names.length)return false;
    const text=el=>String(el?.textContent||'').replace(/\s+/g,' ').trim();
    const enabled=el=>poUploadElementVisible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&!el.closest?.('.disabled,.k-disabled,.k-state-disabled');
    const incomplete=el=>Array.from(el.querySelectorAll?.('.k-file-error,.k-file-progress,[aria-busy="true"],[data-upload-status="pending"],[data-upload-status="uploading"],[data-upload-status="error"]')||[]).some(poUploadElementVisible)||/\b(?:uploading|queued|pending upload|upload failed|upload error|retry upload|cancel upload)\b/i.test(text(el));
    // Pending uploads anywhere on this PO must finish even if a card with the
    // same name was already present before the current upload began.
    const pending=[...doc.querySelectorAll('.k-file-progress,.k-file-error,.fileupload-progress,.fileupload-error,[data-upload-status="pending"],[data-upload-status="uploading"],[data-upload-status="error"]')].filter(poUploadElementVisible);
    if(pending.length)return false;
    const successes=[...doc.querySelectorAll('.k-file-success,[data-upload-status="success"],[data-status="uploaded"]')].filter(poUploadElementVisible);
    const downloads=[...doc.querySelectorAll('a,button,input[type=button],[role=button]')].filter(enabled).filter(el=>/^(?:download|download file)$/i.test(el.tagName==='INPUT'?el.value:text(el)));
    const hasKendoSuccess=name=>successes.some(el=>{
      if(incomplete(el))return false;
      const displayed=[el.getAttribute('data-file-name'),...Array.from(el.querySelectorAll('.k-file-name,[title]')).map(n=>n.getAttribute('title')||n.textContent)].filter(Boolean).map(s=>s.trim());
      return displayed.includes(name);
    });
    const hasFileCard=file=>downloads.some(download=>{
      const href=String(download.getAttribute('href')||'');if(/^(?:blob|data):/i.test(href))return false;
      // Nexvia's Files panel renders Name + Size + Download + Remove cards,
      // not Kendo upload success rows. Walk only the local card ancestors.
      for(let card=download.parentElement,depth=0;card&&depth<6;card=card.parentElement,depth++){
        if(!poUploadElementVisible(card)||['BODY','HTML'].includes(card.tagName))break;
        if(incomplete(card))continue;
        const actions=[...card.querySelectorAll('a,button,input[type=button],[role=button]')].filter(enabled);
        const label=el=>el.tagName==='INPUT'?String(el.value||'').trim():text(el);
        if(actions.filter(el=>/^(?:download|download file)$/i.test(label(el))).length!==1||actions.filter(el=>/^(?:remove|remove file)$/i.test(label(el))).length!==1)continue;
        const content=text(card),size=content.match(/\bSize\s*:\s*(\d+(?:[.,]\d+)?)\s*(B|KB|MB|GB)\b/i);
        if(!/\bName\s*:/i.test(content)||!size)continue;
        const links=[...card.querySelectorAll('a,.k-file-name,[data-file-name]')].filter(poUploadElementVisible);
        const matching=links.filter(el=>(el.getAttribute('data-file-name')||text(el)).trim()===file.name);
        if(matching.length!==1||matching.some(el=>/^(?:blob|data):/i.test(String(el.getAttribute('href')||''))))continue;
        if(Number.isFinite(file.size)){
          const amount=Number(size[1].replace(',','.')),places=(size[1].split(/[.,]/)[1]||'').length,power=['B','KB','MB','GB'].indexOf(size[2].toUpperCase());
          const agrees=[1000,1024].some(base=>Math.abs(file.size-amount*base**power)<=.5*10**(-places)*base**power+1);
          if(!agrees)continue;
        }
        return true;
      }
      return false;
    });
    return files.every(file=>hasKendoSuccess(file.name)||hasFileCard(file));
  }
  function diagnosePoUploads(files=Array.from($('qfile')?.files||[]),doc=document) {
    if(!files.length){log('Attachment check: select the same PDF in the script first, then click Check attachments. This does not upload it or add PO lines.');return;}
    const clipped=(s,n=120)=>String(s||'').replace(/\s+/g,' ').trim().slice(0,n);
    const visible=el=>poUploadElementVisible(el);
    const enabled=el=>visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&!el.closest?.('.disabled,.k-disabled,.k-state-disabled');
    const label=el=>clipped(el.tagName==='INPUT'?el.value:el.textContent||el.getAttribute('aria-label')||el.getAttribute('title'));
    const brief=el=>({tag:el.tagName,classes:clipped(el.className),visible:!!visible(el),disabled:!enabled(el)});
    const controls=[...doc.querySelectorAll('a,button,input[type=button],[role=button]')].filter(el=>!el.closest?.('#qpoRoot'));
    const downloads=controls.filter(el=>/download/i.test(label(el))&&label(el).length<100).slice(0,12);
    const pending=[...doc.querySelectorAll('.k-file-progress,.k-file-error,.fileupload-progress,.fileupload-error,[data-upload-status="pending"],[data-upload-status="uploading"],[data-upload-status="error"]')].filter(visible).slice(0,10);
    log('Attachment check v2.52 (read-only): '+JSON.stringify({files:files.map(f=>({name:f.name,bytes:f.size})),downloadControls:downloads.map(el=>({...brief(el),label:label(el)})),pendingMarkers:pending.map(brief)}));
    if(!downloads.some(visible))log('Attachment check: no visible Download file card found. Open Nexvia Files and confirm the PDF is attached. Use Attach now only if it is absent; do not add PO lines again.');
    for(const [index,button] of downloads.filter(visible).entries()){
      const candidates=[];
      for(let card=button.parentElement,depth=0;card&&depth<10;card=card.parentElement,depth++){
        if(['BODY','HTML'].includes(card.tagName))break;
        const text=String(card.textContent||'').replace(/\s+/g,' ').trim();
        const actions=[...card.querySelectorAll('a,button,input[type=button],[role=button]')].filter(enabled);
        const size=text.match(/\bSize\s*:\s*(\d+(?:[.,]\d+)?)\s*(B|KB|MB|GB)\b/i);
        const links=[...card.querySelectorAll('a,.k-file-name,[data-file-name],[title]')].filter(visible);
        candidates.push({...brief(card),depth,hasNameLabel:/\bName\s*:/i.test(text),sizeLabel:size?size[0]:null,downloads:actions.filter(el=>/^(?:download|download file)$/i.test(label(el))).length,removes:actions.filter(el=>/^(?:remove|remove file)$/i.test(label(el))).length,
          files:files.map(file=>({name:file.name,exactNames:links.filter(el=>(el.getAttribute('data-file-name')||String(el.textContent||'')).trim()===file.name).length,titleNames:links.filter(el=>el.getAttribute('title')===file.name).length,sizeMatches:!Number.isFinite(file.size)||!size?null:[1000,1024].map(base=>{const power=['B','KB','MB','GB'].indexOf(size[2].toUpperCase()),amount=Number(size[1].replace(',','.')),places=(size[1].split(/[.,]/)[1]||'').length;return Math.abs(file.size-amount*base**power)<=.5*10**(-places)*base**power+1;})})),
          busy:!!card.querySelector('.k-file-error,.k-file-progress,[aria-busy="true"],[data-upload-status="pending"],[data-upload-status="uploading"],[data-upload-status="error"]'),statusText:/\b(?:uploading|queued|pending upload|upload failed|upload error|retry upload|cancel upload)\b/i.test(text)});
      }
      log('Attachment card '+(index+1)+': '+JSON.stringify(candidates));
    }
    const ready=uploadedPoFiles(files,doc);log('Attachment check result: '+(ready?'READY — selected PDFs matched the completion checks.':'NOT CONFIRMED — send the Attachment check and Attachment card log entries above. No save or upload was attempted.'));
    return ready;
  }

  function poSaveSuccessNotices(doc=document) {
    return [...doc.querySelectorAll('[role=status],[role=alert],.k-notification-success,.alert-success,.toast-success')].filter(poSaveVisible).map(el=>String(el.textContent||'').replace(/\s+/g,' ').trim()).filter(text=>/^(?:purchase order|po)(?:\s+[a-z0-9/\-]+)?\s+(?:was\s+)?(?:successfully\s+)?(?:created|saved|updated)(?:\s+successfully)?[.!]?$/i.test(text));
  }
  function persistPoSaveAttempt(attempt=poSaveAttempt) {
    // Persist before clicking: a redirect or reload must never repeat Create.
    if(attempt)sessionStorage.setItem(PO_SAVE_KEY,JSON.stringify(attempt));else sessionStorage.removeItem(PO_SAVE_KEY);
  }
  function poSaveStatus(message){if($('qposavestatus'))$('qposavestatus').textContent=message;log(message);}
  function collectSavedPoNumber() {
    if(validationError())return false;
    if(!poSaveAttempt||poSaveAttempt.origin!==location.origin||Date.now()-poSaveAttempt.startedAt>600000)return false;
    const number=gatherPoPageDetails().poNumber;
    if(!number)return false;
    let actual;try{actual=poSaveRows();}catch{return false;}
    if(!samePoSaveRows(poSaveAttempt.rows,actual))return false;
    if(!poSaveAttempt.beforeNumber&&/^Create /i.test(poSaveAttempt.action)){
      poSaveAttempt.outcome='number-collected';poSaveAttempt.createdPoNumber=number;
    }else if(poSaveAttempt.beforeNumber&&number===poSaveAttempt.beforeNumber){
      poSaveAttempt.outcome='existing-number';
    }else return false;
    poSaveAttempt.collectedPoNumber=number;
    persistPoSaveAttempt();
    poSaveStatus('Nexvia Order Number collected: '+number+'.');
    return true;
  }
  function validateAdjustedLines(lines) {
    const groups=new Map();
    for(const i of lines.filter(i=>i.roundingNote)){
      if(!i.roundingOriginal||['description','quantity','unitCost'].some(k=>i[k]!==i.roundingOriginal[k]))throw Error('A corrected-total preview was edited. Read the PDF again before applying its rounding adjustment.');
      const key=(i.supplierRef||'')+'|'+i.roundingNote;groups.set(key,[...(groups.get(key)||[]),i]);
    }
    for(const group of groups.values())if(group.some(i=>i.roundingExpectedCount!==group.length))throw Error('A corrected-total preview has missing lines. Read the PDF again before applying its adjustment.');
  }
  async function autoSavePoAfterChecks(files=[]) {
    if(!$('qpoautosave')?.checked)return false;
    if(poSaveRestoreUnsafe)throw Error('The previous save guard could not be read. Check Nexvia, then clear the save guard manually before trying again.');
    const workflow=existingPoAppendSave;
    if(poSaveAttempt){
      if(!workflow)throw Error('An earlier automatic save is recorded. Check Nexvia and use Collect Order Number; the script will not click Create/Save again.');
      verifyExistingPoAppendSave(workflow);
    }
    const rows=poSaveRows(),beforeNumber=gatherPoPageDetails().poNumber||'';
    if(validationError())throw Error('Nexvia has a validation error. Automatic save was stopped.');
    if(files.length){
      poSaveStatus('Waiting for attached PDFs to finish uploading before saving…');
      let uploaded=false;for(let n=0;n<60;n++){if(uploadedPoFiles(files)){uploaded=true;break;}await sleep(500);}
      if(!uploaded){try{diagnosePoUploads(files);}catch(error){log('Attachment diagnostics could not finish: '+error.message);}}
      if(!uploaded)throw Error('PDF upload completion could not be confirmed. Check the upload and save this PO manually; no automatic save was attempted.');
    }
    // Check again after any upload wait; all rows and their account codes must
    // still be the ones that passed the line workflow.
    if(workflow)verifyExistingPoAppendSave(workflow);
    if(validationError()||beforeNumber!==(gatherPoPageDetails().poNumber||'')||!samePoSaveRows(rows,poSaveRows()))throw Error('The PO changed before saving. Review it and save manually.');
    const control=findPoSaveControl();
    if(/^Create /i.test(control.action)&&beforeNumber)throw Error('This PO already has an Order Number but Nexvia shows Create. Check it manually; automatic creation was stopped.');
    if(!/^Create /i.test(control.action)&&!beforeNumber)throw Error('The existing PO Order Number could not be identified. Save manually.');
    const nextAttempt={version:1,origin:location.origin,startedAt:Date.now(),scope:poWorkflowScope(),beforeNumber,action:control.action,rows,outcome:'unconfirmed',noticesBefore:poSaveSuccessNotices()};
    try{persistPoSaveAttempt(nextAttempt);}catch{throw Error('The browser cannot retain the save attempt across navigation. Save manually.');}
    poSaveAttempt=nextAttempt;existingPoAppendSave=null;
    poSaveStatus('Clicking Nexvia '+control.action+' once. Waiting for the Order Number…');
    control.element.click();
    for(let n=0;n<60;n++){
      if(validationError()){poSaveStatus('Nexvia reported a validation error after the save attempt. Check the PO; automatic saving will not be retried.');return false;}
      const saveNotice=poSaveSuccessNotices().some(text=>!poSaveAttempt.noticesBefore.includes(text));
      if((!beforeNumber||saveNotice)&&collectSavedPoNumber()){return true;}
      await sleep(500);
    }
    poSaveStatus('Save result could not be confirmed. Check Nexvia and use Collect Order Number after it loads. Do not repeat Create without checking.');
    return false;
  }
  function initPoSave(runBusy) {
    try{
      const raw=sessionStorage.getItem(PO_SAVE_KEY),attempt=raw?JSON.parse(raw):null;
      if(attempt&&attempt.version===1&&attempt.origin===location.origin&&Number.isFinite(attempt.startedAt)&&Array.isArray(attempt.rows)&&attempt.rows.length>0&&attempt.rows.length<1000)poSaveAttempt=attempt;
      else if(attempt)poSaveRestoreUnsafe=true;
    }catch{poSaveRestoreUnsafe=true;poSaveStatus('The previous save attempt could not be read. Check Nexvia before saving again.');}
    // Add lines is the user's reviewed instruction to complete this PO.
    $('qpoautosave').checked=true;
    $('qsavecontrolcheck').onclick=()=>runBusy($('qsavecontrolcheck'),'Checking…',async()=>{try{diagnosePoSaveControls();}catch(error){log('Save control check failed: '+error.message);}});
    $('qattachmentcheck').onclick=()=>runBusy($('qattachmentcheck'),'Checking…',async()=>{try{diagnosePoUploads();}catch(error){log('Attachment check failed: '+error.message);}});
    $('qposavecollect').onclick=()=>runBusy($('qposavecollect'),'Collecting…',async()=>{
      if(poSaveAttempt){if(!collectSavedPoNumber())poSaveStatus('No matching saved PO number could be collected. Check Nexvia and the PO rows manually.');}
      else{const number=gatherPoPageDetails().poNumber;poSaveStatus(number?'Current Nexvia Order Number: '+number+'.':'No saved Nexvia Order Number is available yet.');}
    });
    $('qposavereset').onclick=()=>{
      if(busy)return;
      if(confirm('Clear the automatic-save guard only after checking Nexvia for an existing saved PO. This does not undo a save or delete a PO. Continue?')){persistPoSaveAttempt(null);poSaveAttempt=null;existingPoAppendSave=null;poSaveRestoreUnsafe=false;poSaveStatus('Save guard cleared. Check the current PO and enable automatic saving only if needed.');$('qpoautosave').checked=false;}
    };
    if(poSaveAttempt){
      poSaveStatus('A previous save attempt was retained; the same save will not be repeated. Reviewed new invoice additions to a numbered saved PO are checked separately. Collect the Order Number if the earlier result is uncertain.');
      // Page widgets may load late. Never collect a later workflow's attempt.
      const retainedAttempt=poSaveAttempt;
      void(async()=>{for(let n=0;n<20&&poSaveAttempt===retainedAttempt;n++){try{if(collectSavedPoNumber()){return;}}catch(error){poSaveStatus('Automatic completion could not finish: '+error.message);return;}await sleep(500);}})();
    }
  }

  // Read metadata as data only: exact labels and visible PO page fields.
  function poPageCleanValue(value,max=180) {
    const text=String(value??'').replace(/\s+/g,' ').trim();
    return !text||text.length>max||/[<>\x00-\x1f]/.test(text)||/^(?:select|choose|search)(?:\s|\.{2}|$)|^(?:new|draft|not assigned|n\/a|none|undefined|null)$/i.test(text)?'':text;
  }
  function poPageLabelRole(text) {
    const s=String(text||'').toLowerCase().replace(/[.*:#]/g,'').replace(/\s+/g,' ').trim();
    if(/^(supplier|supplier name|vendor|vendor name|company name)$/.test(s))return 'supplier';
    if(/^(po created date|created date|date created|created on|creation date)$/.test(s))return 'poCreatedDate';
    if(/^(job|job name|job number|job no|project|project name|project number|project no)$/.test(s))return 'job';
    if(/^(po|po number|po no|p o number|p o no|purchase order number|purchase order no|order number|order no)$/.test(s))return 'poNumber';
    return '';
  }
  function gatherPoPageDetails(doc=document) {
    const found={supplier:[],job:[],poNumber:[],poCreatedDate:[]};
    const visible=el=>!!el&&!el.closest?.('#qpoRoot,[hidden],[aria-hidden="true"]')&&(!el.getClientRects||el.getClientRects().length>0);
    const read=el=>{
      if(!el||el.type==='password'||el.type==='checkbox')return '';
      const wrapper=el.closest?.('.k-widget,.k-dropdownlist,.k-dropdown,.k-combobox');
      if(!visible(el)&&!visible(wrapper))return '';
      // Kendo dropdowns expose the selected display text through text(), not value().
      try{if(typeof widgetIn==='function'){const w=widgetIn(wrapper||el);if(w&&typeof w.text==='function')return poPageCleanValue(w.text());}}catch{}
      if(el.type==='hidden')return '';
      if(el.tagName==='SELECT')return poPageCleanValue(el.selectedIndex>=0?el.options[el.selectedIndex]?.text:'');
      if(el.matches?.('input,textarea'))return poPageCleanValue(el.value);
      if(el.querySelectorAll?.('input,select,textarea').length)return '';
      return poPageCleanValue(el.textContent);
    };
    const add=(role,el)=>{if(role){const raw=read(el),value=role==='poCreatedDate'?poPageDate(raw.replace(/(?:T|\s)\d{1,2}:\d{2}.*$/,'')):raw;if(value&&!(role==='poNumber'&&/^(?:0|new\b.*|create\b.*|draft\b.*|pending\b.*)$/i.test(value)))found[role].push(value);}};
    for(const label of doc.querySelectorAll('label,dt,th,.control-label,.form-label,.field-label')){
      if(!visible(label))continue;
      const role=poPageLabelRole(label.textContent);if(!role)continue;
      const id=label.getAttribute('for');
      if(id){add(role,doc.getElementById(id));continue;}
      const nested=label.querySelectorAll('input:not([type=hidden]),select,textarea,[role=combobox]');
      if(nested.length===1){add(role,nested[0]);continue;}
      const next=label.nextElementSibling;
      if(next&&/^(INPUT|SELECT|TEXTAREA|SPAN|STRONG|DD|TD|DIV)$/.test(next.tagName)){
        const controls=next.querySelectorAll('input:not([type=hidden]),select,textarea,[role=combobox]');
        if(controls.length===1)add(role,controls[0]);else if(!controls.length&&!poPageLabelRole(next.textContent))add(role,next);
      }
    }
    for(const el of doc.querySelectorAll('input[aria-label],select[aria-label],textarea[aria-label],[role=combobox][aria-label],input[aria-labelledby],select[aria-labelledby],[role=combobox][aria-labelledby]')){
      if(!visible(el))continue;
      let label=el.getAttribute('aria-label');
      if(!label){const ids=(el.getAttribute('aria-labelledby')||'').trim().split(/\s+/);if(ids.length===1){const linked=doc.getElementById(ids[0]);if(visible(linked))label=linked.textContent;}}
      add(poPageLabelRole(label),el);
    }
    // Nexvia shows the project in its page heading, e.g.
    // "New Purchase Order - LN0867 - Milton Green Hotel".
    // Use it only when there is no explicitly labelled job, and never treat the
    // LN project reference as the PO Order Number.
    if(!found.job.length){
      const headings=[...doc.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading],.page-title,.page-header,.content-header,.content-header-title')].filter(visible).map(el=>{
        const title=String(el.textContent||'').replace(/\s+/g,' ').trim();
        if(!/^(?:(?:new|edit|view)\s+)?purchase order\b/i.test(title))return {el,value:''};
        const coded=title.match(/\b(LN\d{3,12}\s*[-–—]\s*.+)$/i);
        const plain=title.match(/^(?:(?:new|edit|view)\s+)?purchase order\s*[-–—]\s*(.+)$/i);
        let value=coded?coded[1]:plain?plain[1]:'';
        if(!coded&&value){
          const leading=value.match(/^((?:PO[-/]?)?\d+)\s*(?:[-–—]\s*(.*))?$/i);
          if(leading){
            const orderNumbers=[...new Set(found.poNumber.map(n=>n.toLowerCase()))];
            value=orderNumbers.length===1&&orderNumbers[0]===leading[1].toLowerCase()?leading[2]||'':'';
          }
        }
        if(/^(?:new|create|edit|view|details)$/i.test(value))value='';
        return {el,value:poPageCleanValue(value)};
      }).filter(h=>h.value);
      // Prefer the actual title over an enclosing header with toolbar text.
      for(const heading of headings.filter(h=>!headings.some(other=>other!==h&&h.el.contains?.(other.el))))found.job.push(heading.value);
    }
    const result={};
    for(const [key,values] of Object.entries(found)){
      const unique=[...new Map(values.map(v=>[v.toLowerCase(),v])).values()];
      if(unique.length===1)result[key]=unique[0];
    }
    return result;
  }
  function poPageDate(value) {
    let y,m,d;const s=String(value||'').trim();let match;
    if((match=s.match(/^(\d{4})-(\d{2})-(\d{2})$/)))[,y,m,d]=match;
    else if((match=s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/)))[,d,m,y]=match;
    else if((match=s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/))){
      [,d,m,y]=match;const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
      const index=months.findIndex(name=>m.toLowerCase()===name||m.toLowerCase()===name.slice(0,3));if(index<0)return '';m=index+1;
    }else return '';
    const iso=String(y)+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0'),date=new Date(iso+'T12:00:00Z');
    return Number(y)>=1900&&Number(y)<=2199&&Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===iso?iso:'';
  }
  // ---------- ATTACH PDF TO THE PO ----------
  const notPanel = (e) => !(panel && panel.contains(e));
  function findUploadInput() {
    const inputs = [...document.querySelectorAll('input[type=file]')].filter(notPanel);
    if (!inputs.length) return null;
    const score = (inp) => {
      let el = inp;
      for (let k = 0; k < 6 && el; k++) {
        const txt = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' + (k > 2 ? '' : el.textContent || '');
        if (/attach|document|upload|file/i.test(txt)) return 2;
        el = el.parentElement;
      }
      return 1;
    };
    return inputs.sort((a, b) => score(b) - score(a))[0];
  }

  async function openAttachTab() {
    const tab = [...document.querySelectorAll('a, button, li, span, div')]
      .filter((e) => e.offsetParent && notPanel(e) &&
        /^(\+\s*)?(attachments?|documents?|files?|uploads?|add (file|attachment|document)s?)(\s*\(\d+\))?$/i.test(e.textContent.trim()))
      .sort((a, b) => a.textContent.length - b.textContent.length)[0];
    if (!tab) return false;
    fire(tab);
    await sleep(1000);
    return true;
  }

  async function attachFile() {
    const files = Array.from($('qfile').files);
    if (!files.length) { toast('Choose the PDF first', false); return false; }
    let inp = findUploadInput();
    if (!inp && await openAttachTab()) inp = findUploadInput();
    if (!inp) {
      log('Attach: no file upload box found on this PO page.');
      toast("Couldn't find where to attach files on this PO - please attach the PDF manually", false);
      return false;
    }
    if(files.length>1 && !inp.multiple){log('Attach: this Nexvia upload box accepts one file at a time. Attach all '+files.length+' selected PDFs manually; no batch files were sent.');toast('Attach the selected invoice PDFs manually in Nexvia',false);return false;}
    const dt = new DataTransfer();
    files.forEach(file=>dt.items.add(file));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    files.forEach(file=>log(`Attach: sent ${file.name} to the PO's upload box.`));
    return true;
  }

  function debug() {
    const root = gridRoot();
    const rows = getRows();
    console.log('[Quote→PO] grid root', root, 'rows', rows, 'add button', findAddBtn(), 'kendo', !!window.kendo, 'grid', rows[0] && kGrid(rows[0]));
    Object.values(CFG.cols).forEach((c) => console.log('[Quote→PO] header', c, findHeader(c)));
    log(`Debug: grid ${root ? 'found' : 'NOT found'}, ${rows.length} row(s). Details in console (F12).`);
    const samples = [...new Set([rows[0], ...rows.filter(rowIsEditing), rows[rows.length - 1]])].filter(Boolean).slice(0, 3);
    samples.forEach((row) => log('Breakdown diagnostic (read only): ' + JSON.stringify(breakdownInfo(row))));
  }

  // ---------- UI ----------
  let items = [];
  let cmp = [];
  let mode = localStorage.getItem('qpoMode') === 'inv' ? 'inv' : 'new';
  let busy = false;
  let panel, $, log = (m) => console.log('[Quote→PO]', m);

  function mount() {
  panel = document.createElement('div');
  panel.id = 'qpoRoot';
  panel.innerHTML = `
  <style>
    #qpo{position:fixed;right:20px;bottom:20px;z-index:99999;width:640px;max-height:85vh;overflow:auto;
      background:#f6f8fa;border:1px solid #d5dde5;border-radius:12px;box-shadow:0 12px 40px rgba(16,24,40,.22);
      font:13px 'Segoe UI',Arial,sans-serif;color:#1f2933;display:none}
    #qpo *{box-sizing:border-box}
    #qpo label{font-weight:normal;margin:0}
    #qpo #qdocrefs label{display:block;overflow-wrap:anywhere}
    #qpo #qfname{overflow-wrap:anywhere}
    #qpo label.f{font-weight:600 !important;margin-bottom:4px !important}
    #qpo .chk label{font-weight:500}
    #qpo input[type=file]{display:none !important}
    #qpo input:not([type]){height:34px;margin:0}
    #qpo header{position:sticky;top:0;z-index:5;background:linear-gradient(135deg,#2f3a45,#3d4b59);color:#fff;
      padding:12px 16px;display:flex;justify-content:space-between;align-items:center;border-radius:12px 12px 0 0}
    #qpo header .t{font-weight:600;font-size:14px}
    #qpo header .st{font-size:11px;opacity:.7;margin-top:1px}
    #qpo #qx{cursor:pointer;width:28px;height:28px;display:flex;align-items:center;justify-content:center;border-radius:6px;font-size:16px}
    #qpo #qx:hover{background:rgba(255,255,255,.15)}
    #qpo .b{padding:14px 16px 16px}
    #qpo .seg{display:flex;background:#e4e9ef;border-radius:8px;padding:3px;margin-bottom:12px}
    #qpo .seg button{flex:1;background:transparent;color:#52606d;padding:7px;border-radius:6px}
    #qpo .seg button.on{background:#fff;color:#1f2933;box-shadow:0 1px 3px rgba(0,0,0,.12)}
    #qpo .card{background:#fff;border:1px solid #e1e7ed;border-radius:10px;padding:12px 14px;margin-bottom:12px}
    #qpo .h{font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#52606d;margin-bottom:10px;
      display:flex;align-items:center;gap:8px}
    #qpo .n{background:#3a8dde;color:#fff;border-radius:50%;width:20px;height:20px;display:inline-flex;align-items:center;
      justify-content:center;font-size:11px;margin-right:6px}
    #qpo label.f{display:block;font-size:12px;color:#3e4c59}
    #qpo input:not([type]),#qpo textarea{width:100%;padding:7px 10px;border:1px solid #cbd2d9;border-radius:6px;
      font:13px 'Segoe UI',Arial;background:#fff;color:#1f2933;outline:none;transition:border-color .15s,box-shadow .15s}
    #qpo input:focus,#qpo textarea:focus{border-color:#3a8dde;box-shadow:0 0 0 3px rgba(58,141,222,.15)}
    #qpo .drop{display:flex;align-items:center;gap:12px;border:2px dashed #b8c4d0;border-radius:10px;padding:14px;
      cursor:pointer;background:#fafcfe;transition:all .15s}
    #qpo .drop:hover,#qpo .drop.over{border-color:#3a8dde;background:#eef6fd}
    #qpo .drop.has{border-style:solid;border-color:#2e9e5b;background:#f0faf4}
    #qpo .drop .ic{font-size:24px}
    #qpo .drop b{display:block;font-size:13px}
    #qpo .drop span.s{color:#7b8794;font-size:12px}
    #qpo details summary{cursor:pointer;color:#3a8dde;font-size:12px;margin-top:10px;user-select:none}
    #qpo details textarea{height:90px;margin-top:6px;resize:vertical}
    #qpo .chk{display:flex;justify-content:space-between;align-items:center;margin-top:10px;font-size:12px}
    #qpo .chk label{display:flex;align-items:center;gap:6px;cursor:pointer}
    #qpo .row{display:flex;gap:10px;margin-top:10px}
    #qpo .row > div{flex:1}
    #qpo small{color:#7b8794;font-size:11px;display:block;margin-top:4px}
    #qpo .cb{position:relative}
    #qpo .cb input{padding-right:30px}
    #qpo .cb .arr{position:absolute;right:10px;top:50%;transform:translateY(-50%);pointer-events:none;color:#7b8794;font-size:10px}
    #qpo .cb .list{position:absolute;left:0;right:0;top:calc(100% + 4px);max-height:240px;overflow:auto;background:#fff;
      border:1px solid #d5dde5;border-radius:8px;box-shadow:0 8px 24px rgba(16,24,40,.15);z-index:10;display:none;padding:4px}
    #qpo .cb .opt{padding:7px 10px;border-radius:5px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #qpo .cb .opt.act{background:#eef6fd}
    #qpo .cb .opt.sel{font-weight:600;color:#1f6fbf}
    #qpo .cb .opt mark{background:#fff3c4;color:inherit;padding:0}
    #qpo .cb .none{padding:8px 10px;color:#7b8794}
    #qpo button{font:600 13px 'Segoe UI',Arial;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;transition:filter .15s}
    #qpo button:hover{filter:brightness(1.08)}
    #qpo button:disabled{background:#9aa5b1 !important;color:#fff !important;cursor:not-allowed;
      filter:none;box-shadow:none}
    #qpo button.is-loading{cursor:progress !important}
    #qpo button.is-loading::before{content:'';display:inline-block;width:12px;height:12px;margin-right:7px;
      border:2px solid rgba(255,255,255,.45);border-top-color:#fff;border-radius:50%;vertical-align:-2px;
      animation:qpo-spin .8s linear infinite}
    @keyframes qpo-spin{to{transform:rotate(360deg)}}
    @media(prefers-reduced-motion:reduce){#qpo button.is-loading::before{animation:none}}
    #qpo .pri{background:#3a8dde;color:#fff}
    #qpo .go{background:#2e9e5b;color:#fff;width:100%;padding:11px;font-size:14px;margin-top:10px}
    #qpo .go:disabled{background:#9aa5b1;cursor:wait}
    #qpo .ghost{background:transparent;color:#52606d;border:1px solid #cbd2d9;padding:5px 10px;font-size:12px}
    #qpo .tblwrap{max-height:280px;overflow:auto;border:1px solid #e1e7ed;border-radius:8px}
    #qpo table{width:100%;border-collapse:collapse}
    #qpo th{position:sticky;top:0;background:#f0f4f8;font-size:11px;text-transform:uppercase;color:#52606d;font-weight:600;
      padding:6px;text-align:left;z-index:1}
    #qpo td{border-top:1px solid #eef1f4;padding:4px 6px;vertical-align:middle}
    #qpo td input{padding:4px 6px !important;font-size:12px !important;border-color:#e1e7ed !important}
    #qpo td select{width:100%;padding:4px 4px;font:12px 'Segoe UI',Arial;border:1px solid #e1e7ed;border-radius:6px;background:#fff;color:#1f2933}
    #qpo tr.check td{background:#fff8e1}
    #qpo td.amt,#qpo th.amt{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
    #qpo .del{cursor:pointer;color:#c0392b;opacity:.5;padding:0 4px}
    #qpo .del:hover{opacity:1}
    #qpo .tot{display:flex;justify-content:space-between;align-items:center;margin-top:8px;font-size:13px;gap:10px;flex-wrap:wrap}
    #qpo .tot b{font-size:15px}
    #qpo .warn{color:#a07800}
    #qpo .desc{max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #qpo .old{color:#9aa5b1;text-decoration:line-through;font-size:11px;display:block}
    #qpo .chg{color:#b26a00;font-weight:600}
    #qpo .badge{font-size:11px;font-weight:600;padding:2px 8px;border-radius:10px;white-space:nowrap}
    #qpo .b-same{background:#e7f6ec;color:#2e7d4f}
    #qpo .b-changed{background:#fff3d6;color:#a06600}
    #qpo .b-new{background:#e3f0fc;color:#1f6fbf}
    #qpo .b-keep{background:#edf1f5;color:#607080}
    #qpo .b-conflict{background:#fff0d8;color:#915400}
    #qpo .b-missing{background:#fde8e6;color:#b03a2e}
    #qpo tr.dim td{opacity:.55}
    #qpo .loghead{display:flex;justify-content:space-between;align-items:center}
    #qpo #qlog{margin-top:8px;font:12px Consolas,monospace;color:#3e4c59;background:#f6f8fa;border-radius:6px;padding:8px;
      white-space:pre-wrap;max-height:110px;overflow:auto}
    #qpo #qlog:empty{display:none}
    #qpo .only-new,#qpo .only-inv{display:none}
    #qpo.m-new .only-new{display:block}
    #qpo.m-inv .only-inv{display:block}
    #qpo.m-inv span.only-inv{display:inline}
    #qpo.m-new .row.only-new{display:flex}
    #qpoBtn{position:fixed;right:20px;bottom:20px;z-index:99998;background:linear-gradient(135deg,#2e9e5b,#27874d);color:#fff;
      border:0;border-radius:32px;padding:18px 30px;font:700 18px 'Segoe UI',Arial;box-shadow:0 6px 18px rgba(46,158,91,.35);cursor:pointer}
    #qpoBtn:hover{filter:brightness(1.07)}
    #qpo #qdelete{width:500px;max-width:calc(100vw - 32px);max-height:80vh;overflow:auto;padding:20px;
      border:1px solid #d5dde5;border-radius:12px;background:#fff;color:#1f2933;
      box-shadow:0 12px 40px rgba(16,24,40,.25);font:13px 'Segoe UI',Arial,sans-serif}
    #qpo #qdelete::backdrop{background:rgba(16,24,40,.4)}
    #qpo #qdeleteTitle{font-size:17px;margin:0 0 12px}
    #qpo #qdeleteList{max-height:220px;overflow:auto;padding-left:22px;line-height:1.5}
    #qpo #qdeleteList li{margin:5px 0;overflow-wrap:anywhere}
    #qpo .dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px;flex-wrap:wrap}
    #qpo #qdeleteApply{background:#b03a2e;color:#fff}

    /* Scoped settings layout; keeps Nexvia page styles out of these controls. */
    #qpo{max-width:calc(100vw - 24px)}
    #qpo .settings-panel{border:1px solid #e1e7ed;border-radius:8px;background:#fafcfe;margin:12px 0}
    #qpo .settings-panel > summary{display:flex;align-items:center;justify-content:space-between;gap:14px;list-style:none;margin:0;padding:12px 14px;color:#334e68;font-size:13px;line-height:1.4;border-radius:8px}
    #qpo .settings-panel > summary::-webkit-details-marker{display:none}
    #qpo .settings-panel > summary::after{content:'›';font-size:22px;line-height:1;color:#627d98;transform:rotate(90deg);transition:transform .15s}
    #qpo .settings-panel[open] > summary::after{transform:rotate(-90deg)}
    #qpo .settings-panel[open] > summary{border-bottom:1px solid #e1e7ed;border-radius:8px 8px 0 0}
    #qpo .settings-panel > summary:hover{background:#f0f5fa}
    #qpo .settings-panel > summary small{margin:3px 0 0;font-size:11px;font-weight:400;color:#627d98}
    #qpo .settings-body{padding:14px;display:grid;gap:16px;min-width:0}
    #qpo .settings-section{min-width:0;margin:0;padding:0}
    #qpo .settings-section + .settings-section{border-top:1px solid #e1e7ed;padding-top:16px}
    #qpo .settings-section h4{margin:0 0 12px;font:600 12px 'Segoe UI',Arial;color:#334e68}
    #qpo .section-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap}
    #qpo .section-heading h4{margin:0}
    #qpo .field{min-width:0;margin-bottom:12px}
    #qpo .field:last-child{margin-bottom:0}
    #qpo .settings-body input:not([type=checkbox]):focus{outline:none;border-color:#3a8dde;box-shadow:0 0 0 3px rgba(58,141,222,.15)}
    #qpo .settings-body input:disabled{background:#f0f4f8;color:#627d98}
    #qpo label.check-row{display:flex;align-items:flex-start;gap:10px;padding:0;margin:12px 0 0;cursor:pointer;font-size:12px;line-height:1.5;color:#334e68;text-align:left}
    #qpo label.check-row input[type=checkbox]{appearance:auto;flex:0 0 16px;width:16px;height:16px;min-height:0;margin:2px 0 0;padding:0;accent-color:#3a8dde;box-shadow:none}
    #qpo .check-row > span{min-width:0;display:block}
    #qpo .check-row b{font-weight:600}
    #qpo .check-row small{margin:3px 0 0;line-height:1.5;color:#627d98}
    #qpo .settings-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
    #qpo .settings-actions button{min-height:34px;margin:0}
    #qpo .saved-layouts{display:grid;gap:10px;margin-top:12px;color:#627d98;font-size:12px;overflow-wrap:anywhere}
    #qpo .saved-layouts:empty{display:none}
    #qpo .saved-layouts > div{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 12px;align-items:center;padding:12px;background:#fff;border:1px solid #e1e7ed;border-radius:7px}
    #qpo .saved-layouts > div > span{color:#334e68;font-weight:600;line-height:1.5;overflow-wrap:anywhere}
    #qpo .saved-layouts > div > button{white-space:nowrap;margin:0}
    #qpo .saved-layouts details{grid-column:1/-1;min-width:0}
    #qpo .saved-layouts details summary{margin:0;font-size:11px}
    #qpo .saved-layouts pre{max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:11px Consolas,monospace;padding:10px;background:#f0f4f8;border-radius:6px;margin:8px 0 0}
    #qpo .settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
    #qpo .settings-grid .field{margin:0}
    #qpo .full-field{grid-column:1/-1}
    #qpo .settings-panel > summary:focus-visible,#qpo button:focus-visible{outline:2px solid #3a8dde;outline-offset:3px}
    #qpo .h:has(#qparse){flex-wrap:wrap;gap:10px}
    @media(max-width:520px){
      #qpo{right:12px;bottom:12px}
      #qpo .b{padding:10px}
      #qpo .saved-layouts > div{grid-template-columns:minmax(0,1fr)}
      #qpo .saved-layouts details{grid-column:auto}
      #qpo .saved-layouts > div > button{justify-self:start}
    }
  </style>
  <button id="qpoBtn">New/Update PO</button>
  <div id="qpo">
    <header>
      <div><div class="t">Quote → PO lines</div><div class="st" id="qsub">Import supplier quote lines into this PO</div></div>
      <span id="qx" title="Close (Esc)">✕</span>
    </header>
    <div class="b">
      <div class="seg">
        <button id="qmnew">New PO</button>
        <button id="qminv">Update PO</button>
      </div>

      <div class="card">
        <div class="h"><span class="n">1</span><span id="qdoc">Quote</span></div>
        <label class="drop" id="qdrop">
          <span class="ic">\uD83D\uDCC4</span>
          <div><b id="qfname">Choose or drop PDFs</b><span class="s">Select multiple PDFs from the same supplier, or drag them here</span></div>
          <input type="file" id="qfile" accept=".pdf" multiple hidden style="display:none !important">
        </label>
        <button class="ghost" id="qclearfile" style="display:none;margin-top:6px">Clear PDFs</button>
        <div id="qdocrefs" style="margin-top:10px"></div>
        <small>Select all PDFs for this batch together. Choosing files again replaces the selection.</small>
        <details><summary>or paste lines / Excel rows</summary>
          <textarea id="qtext" placeholder="Description  Qty  Rate  Total"></textarea>
        </details>
        <div class="chk">
          <label><input type="checkbox" id="qattach"> Upload the selected PDFs before adding / updating PO lines</label>
          <button class="ghost" id="qattachnow">Attach now</button>
        </div>
      </div>

      <div class="card">
        <div class="h"><span class="n">2</span>PO details</div>
        <label class="f">Acct# <span style="color:#c0392b">*</span> <span class="only-inv" style="font-weight:normal">(auto from existing lines)</span></label>
        <div class="cb">
          <input id="qacct" autocomplete="off" placeholder="Search accounts...">
          <span class="arr">▼</span>
          <div class="list" id="qacctbox"></div>
        </div>
        <div class="only-inv" style="margin-top:10px"><label class="f" for="qinvoiceAction">Update action</label><select id="qinvoiceAction" style="width:100%;padding:8px"><option value="append">Add invoices — keep existing PO lines</option><option value="match">Match PO to one invoice — update / delete lines</option></select><small id="qactionhint">Add each invoice as separate lines. Existing PO lines are retained.</small></div>
        <small class="only-inv" id="qaccthint">Existing PO lines supply the Acct# for new invoice lines.</small>
        <label class="f" style="margin-top:10px">Tax</label>
        <div class="cb">
          <input id="qtaxv" autocomplete="off" placeholder="GST Applied">
          <span class="arr">▼</span>
          <div class="list" id="qtaxbox"></div>
        </div>
        <label class="f" style="margin-top:10px">Breakdown Type <span class="only-inv" style="font-weight:normal">(auto from existing lines)</span></label>
        <input id="qbd" list="qbdoptions" placeholder="Detected from existing PO lines, or enter manually">
        <datalist id="qbdoptions"></datalist>
        <small class="only-inv" id="qbdhint">Existing PO lines supply the Breakdown Type for new invoice lines.</small>
        <div class="row">
          <div id="qrefwrap"><label class="f" for="qref">Supplier Ref *</label><input id="qref" required aria-required="true" placeholder="Supplier quote / invoice / order reference"></div>
          <div class="only-new" style="flex:0 0 110px"><label class="f">Start at line</label><input id="qstart" value="1"></div>
        </div>
        <small class="only-new">Breakdown Type is only used if Nexvia leaves it empty on a new row.</small>
        <details><summary>Backup default (Cost Category)</summary>
          <div class="row">
            <div><label class="f">Cost Category</label><input id="qcc"></div>
          </div>
          <small>Only used if Nexvia leaves the field empty on a new row.</small>
        </details>
      </div>

      <div class="card">
        <div class="h" style="justify-content:space-between">
          <span><span class="n">3</span>Lines</span>
          <span><button class="pri" id="qparse">Read quote</button></span>
        </div>
        <details id="qservicesettings" class="settings-panel">
          <summary><span><b>NAS connection &amp; saved layouts</b><small>Service connection, device preferences and reusable PDF layouts</small></span></summary>
          <div class="settings-body">
            <section class="settings-section" aria-labelledby="qconnectiontitle">
              <h4 id="qconnectiontitle">Service connection</h4>
              <div class="field"><label class="f" for="qserviceurl">NAS service URL</label><input id="qserviceurl" placeholder="https://your-nas.example" autocomplete="off"></div>
              <div class="field"><label class="f" for="qservicetoken">Service access token</label><input id="qservicetoken" type="password" autocomplete="off" aria-describedby="qtokenhelp"></div>
              <small id="qtokenhelp">Use your NAS service access token for saved PDF layouts.</small>
              <label class="check-row"><input type="checkbox" id="qserviceremember"><span><b>Remember token on this device</b><small>Trusted devices only. Otherwise the token is kept for this tab.</small></span></label>
              <div class="settings-actions"><button type="button" class="ghost" id="qservicesave">Save NAS settings</button></div>
            </section>
            <section class="settings-section" aria-labelledby="qsavedtitle">
              <div class="section-heading"><h4 id="qsavedtitle">Saved PDF layouts</h4><button type="button" class="ghost" id="qlayoutmanage">Refresh layouts</button></div>
              <label class="check-row"><input type="checkbox" id="quselearned"><span><b>Try saved layouts automatically</b><small>Sends extracted text to your NAS to match an existing saved layout.</small></span></label>
              <div id="qlayoutlist" class="saved-layouts"></div>
            </section>
          </div>
        </details>
        <label class="check-row"><input type="checkbox" id="qrounding" checked><span><b>Use calculated totals for small rounding differences</b><small>Up to $0.10 per document; larger GST corrections apply only to PDFs confirmed for that calculation. Printed and calculated totals are shown in the preview and log. Review before adding.</small></span></label><div id="qroundingnotice" role="status" style="display:none;padding:12px;background:#fff3c4"></div>
        <div id="qreceipttax" role="group" aria-label="Receipt GST treatment" style="display:none;padding:12px;background:#fff3c4">
          <b>Receipt tax treatment</b><small id="qreceipttaxprompt"></small>
          <div class="settings-actions"><button type="button" class="ghost" id="qreceiptgst">GST included</button><button type="button" class="ghost" id="qreceiptnogst">No GST</button></div>
        </div>
        <div id="qreceipttaxnotice" role="status" style="display:none;padding:12px;background:#eef6fd"></div>
        <small id="qhint" style="margin:0">Choose a PDF above, then read and review its item lines.</small>
        <div id="qlines" style="display:none">
          <div class="tblwrap"><table id="qtbl"></table></div>
          <div class="tot" id="qtot"></div>
          <button class="go" id="qgo">Add lines & save PO</button>
        </div>
        <div id="qcmp" style="display:none">
          <div class="tblwrap"><table id="qctbl"></table></div>
          <div class="tot" id="qctot"></div>
          <button class="go" id="qapply">Apply ticked changes</button>
        </div>
      </div>

      <div class="card">
        <label class="check-row" style="margin:0"><input type="checkbox" id="qpoautosave"><span><b>Automatically save after adding lines</b><small>Add lines also saves through Nexvia’s Create/Save and Continue Editing after uploads and line checks finish.</small></span></label>
        <details class="settings-panel"><summary>Save recovery and diagnostics</summary><div class="settings-actions"><button type="button" class="ghost" id="qsavecontrolcheck">Check save controls</button><button type="button" class="ghost" id="qattachmentcheck">Check attachments</button><button type="button" class="ghost" id="qposavecollect">Collect Order Number</button><button type="button" class="ghost" id="qposavereset">Clear save guard</button></div></details>
        <small id="qposavestatus" role="status">Add lines also saves the PO when automatic saving is enabled. Review the preview before clicking.</small>
      </div>

      <div class="card" style="margin-bottom:0">
        <div class="loghead">
          <div class="h" style="margin:0">Log</div>
          <div><details style="display:inline-block"><summary>Diagnostics</summary><button class="ghost" id="qdbg">Debug grid</button></details> <button class="ghost" id="qclear">Clear log</button></div>
        </div>
        <div id="qlog"></div>
      </div>
    </div>
    <dialog id="qdelete" aria-labelledby="qdeleteTitle" aria-describedby="qdeleteInfo qdeleteNote">
      <h3 id="qdeleteTitle"></h3>
      <p id="qdeleteInfo">These selected PO lines are missing from the invoice:</p>
      <ul id="qdeleteList"></ul>
      <p id="qdeleteNote">Selected updates and additions will also be applied. Review the PO before clicking Save in Nexvia.</p>
      <div class="dialog-actions">
        <button type="button" class="ghost" id="qdeleteCancel" autofocus disabled>Cancel</button>
        <button type="button" id="qdeleteApply" disabled>Apply changes</button>
      </div>
    </dialog>
  </div>`;
  document.body.appendChild(panel);
  $ = (id) => panel.querySelector('#' + id);
  log = (m) => { $('qlog').textContent += m + '\n'; $('qlog').scrollTop = 1e9; console.log('[Quote→PO]', m); };
  const money = (v) => isNaN(v) ? '-' : '$' + v.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // ----- mode switch -----
  function setMode(m) {
    mode = m;
    localStorage.setItem('qpoMode', m);
    const box = $('qpo');
    box.classList.toggle('m-new', m === 'new');
    box.classList.toggle('m-inv', m === 'inv');
    $('qmnew').classList.toggle('on', m === 'new');
    $('qminv').classList.toggle('on', m === 'inv');
    const batch=$('qfile').files.length>1;
    $('qdoc').textContent = m === 'new' ? (batch?'Documents':'Quote') : (batch?'Invoices':'Invoice');
    $('qparse').textContent = m === 'new' ? (batch?'Read PDFs':'Read quote') : 'Compare with PO';
    $('qsub').textContent = m === 'new' ? 'Import supplier document lines into this PO' : $('qinvoiceAction').value==='append'?'Add invoices to this PO and keep its existing lines':'Update this PO to match the supplier invoice';
    $('qlines').style.display = m === 'new' && items.length ? 'block' : 'none';
    $('qcmp').style.display = m === 'inv' && cmp.length ? 'block' : 'none';
    $('qhint').style.display = (m === 'new' ? items.length : cmp.length) ? 'none' : 'block';
    if (m === 'inv') {
      const po = readPoLines();
      syncInvoiceAccount(po, true);
      syncInvoiceBreakdown(po, true);
    } else {
      $('qacct').value = localStorage.getItem('qpoAcct') || '';
      $('qbd').value = localStorage.getItem('qpo2_qbd') || '';
    }
  }
  $('qmnew').onclick = () => { if (!busy) setMode('new'); };
  $('qminv').onclick = () => { if (!busy) setMode('inv'); };

  // ----- file picker / drag & drop -----
  const drop = $('qdrop');
  const savedDocumentRefs = new Map();
  let priorSelectionKeys=[];
  const fileKey = (f) => [f.name,f.size,f.lastModified].join('|');
  const showFile = () => {
    const files = Array.from($('qfile').files);
    const keys=files.map(fileKey);
    if(files.length===1 && priorSelectionKeys.length && (priorSelectionKeys.length!==1 || priorSelectionKeys[0]!==keys[0]))$('qref').value=savedDocumentRefs.get(keys[0])||'';
    if(keys.length)priorSelectionKeys=keys;
    $('qdoc').textContent=mode==='new'?(files.length>1?'Documents':'Quote'):(files.length>1?'Invoices':'Invoice');
    $('qparse').textContent=mode==='new'?(files.length>1?'Read PDFs':'Read quote'):'Compare with PO';
    $('qfname').textContent = files.length > 1 ? files.length+' PDFs selected' : files[0]?.name || 'Choose or drop PDFs';
    drop.classList.toggle('has', !!files.length);
    $('qclearfile').style.display = files.length ? 'inline-block' : 'none';
    $('qdocrefs').replaceChildren();
    $('qrefwrap').style.display = files.length > 1 && !$('qtext').value.trim() ? 'none' : '';
    if (files.length > 1) files.forEach((file,index) => {
      const row=document.createElement('div');row.style.marginBottom='10px';
      const label=document.createElement('label');label.className='f';label.htmlFor='qdocref'+index;label.textContent=file.name+' — Supplier Ref *';
      const input=document.createElement('input');input.id='qdocref'+index;input.required=true;input.setAttribute('aria-required','true');input.style.width='100%';input.placeholder='Invoice / quote reference for this PDF';input.value=savedDocumentRefs.get(fileKey(file))||'';
      input.addEventListener('input',()=>{savedDocumentRefs.set(fileKey(file),input.value);clearReadPreview();});
      row.append(label,input);$('qdocrefs').append(row);
    });
    clearReadPreview();
  };
  $('qfile').onchange = showFile;
  $('qclearfile').onclick = () => { $('qfile').value = ''; showFile(); };
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => {
    if (e.dataTransfer.files.length) { $('qfile').files = e.dataTransfer.files; showFile(); }
  });

  // ----- attach option -----
  $('qinvoiceAction').onchange = () => { clearReadPreview(); $('qsub').textContent=$('qinvoiceAction').value==='append'?'Add invoices to this PO and keep its existing lines':'Update this PO to match the supplier invoice'; $('qactionhint').textContent=$('qinvoiceAction').value==='append'?'Add each invoice as separate lines. Existing PO lines are retained.':'Compare one invoice with the PO. Selected missing lines will be deleted.'; $('qapply').textContent=$('qinvoiceAction').value==='append'?'Add ticked invoice lines':'Apply ticked changes'; };
  $('qref').addEventListener('input',()=>{if($('qfile').files.length===1)savedDocumentRefs.set(fileKey($('qfile').files[0]),$('qref').value);if(mode==='inv' && $('qinvoiceAction').value==='append')clearReadPreview();});
  $('qtext').addEventListener('input',()=>{if($('qfile').files.length>1)$('qrefwrap').style.display=$('qtext').value.trim()?'':'none';clearReadPreview();});
  $('qattach').checked = localStorage.getItem('qpoAttach') !== '0';
  $('qattach').onchange = () => localStorage.setItem('qpoAttach', $('qattach').checked ? '1' : '0');
  $('qattachnow').onclick = () => runBusy($('qattachnow'), 'Attaching PDF…', async () => {
    if (await attachFile()) toast('✓ Selected PDF(s) sent to the PO upload box; check their upload status.');
  });

  // ----- backup defaults -----
  ['qcc', 'qbd'].forEach((id) => {
    $(id).value = localStorage.getItem('qpo2_' + id) || '';
    $(id).onchange = () => {
      if (id === 'qbd' && mode === 'inv') syncInvoiceBreakdown(readPoLines());
      else localStorage.setItem('qpo2_' + id, $(id).value.trim());
    };
  });

  // Reads the options from one of Nexvia's dropdown columns on an existing row
  async function readOptions(colName) {
    for (const r of rowEls()) {
      const c = cellIn(r, colName);
      if (!c) continue;
      if (!widgetIn(c) && !c.querySelector('select')) { fire(c); await sleep(CFG.stepDelay); }
      const w = widgetIn(c);
      if (w && w.dataSource) {
        try { if (!w.dataSource.data().length) await w.dataSource.read(); } catch (e) {}
        const tf = w.options && w.options.dataTextField;
        const list = dropdownDataItems(w).map((d) => dropdownText(d, tf)).filter(Boolean);
        if (list.length) return list;
      }
      const sel = c.querySelector('select');
      if (sel) return [...sel.options].map((o) => o.text.trim()).filter(Boolean);
    }
    return [];
  }

  // Saved option lists (loaded from Nexvia once, kept in this browser)
  function optionList(key, col, label) {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(key) || '[]'); } catch (e) { list = []; }
    let loading = null;
    return {
      get: () => list,
      set(l) {
        list = [...new Set(l.map((x) => String(x).trim()).filter(Boolean))];
        localStorage.setItem(key, JSON.stringify(list));
      },
      load() {
        if (loading) return loading;
        loading = (async () => {
          try {
            const l = await readOptions(col);
            if (l.length) { this.set(l); log(`Loaded ${l.length} ${label} options from Nexvia.`); }
          } catch (e) { console.warn('[Quote→PO] load ' + label, e); }
          loading = null;
          return list;
        })();
        return loading;
      },
    };
  }
  const acctOpts = optionList('qpoAcctList', CFG.cols.acct, 'Acct#');
  const taxOpts = optionList('qpoTaxList', CFG.cols.tax, 'Tax');
  const measOpts = optionList('qpoMeasureList', CFG.cols.measure, 'Measure');

  // Searchable dropdown (type to filter, arrows + Enter, click to pick)
  const combos = [];
  function makeCombo({ input, box, opts, valueKey, def, minList, noun, preferred }) {
    input.value = localStorage.getItem(valueKey) || def || '';
    let shown = [], act = -1, tried = false;
    const all = () => {
      const l = [...new Set([...(preferred ? preferred() : []), ...opts.get()])];
      return l.length ? l : (def ? [def] : []);
    };
    function renderList(q) {
      const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!tried && all().length < minList) {
        tried = true;   // only try loading from Nexvia once per page
        opts.load().then(() => { if (box.style.display === 'block') renderList(q); });
      }
      const list = all();
      if (!list.length) { box.innerHTML = `<div class="none">Loading ${noun} from Nexvia… (needs at least one row in the PO)</div>`; shown = []; return; }
      shown = list.filter((a) => words.every((w) => a.toLowerCase().includes(w))).slice(0, 300);
      const cur = shown.indexOf(input.value);
      act = shown.length ? (cur >= 0 ? cur : 0) : -1;
      if (!shown.length) { box.innerHTML = `<div class="none">No matching ${noun}</div>`; return; }
      box.innerHTML = shown.map((a, i) => {
        let h = esc(a);
        words.forEach((w) => {
          const re = new RegExp('(' + esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
          h = h.replace(re, '<mark>$1</mark>');
        });
        return '<div class="opt' + (i === act ? ' act' : '') + (a === input.value ? ' sel' : '') + '" data-i="' + i + '">' + h + '</div>';
      }).join('');
    }
    const scrollAct = () => { const el = box.querySelector('.opt.act'); if (el) el.scrollIntoView({ block: 'nearest' }); };
    const open = (q) => { renderList(q); box.style.display = 'block'; scrollAct(); };
    const close = () => { box.style.display = 'none'; };
    const save = () => localStorage.setItem(valueKey, input.value.trim() || def || '');
    function pick(a) { input.value = a; input.style.borderColor = ''; save(); close(); }
    input.addEventListener('focus', () => { input.select(); open(''); });
    input.addEventListener('click', () => { if (box.style.display !== 'block') open(''); });
    input.addEventListener('input', () => open(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (box.style.display !== 'block') return open('');
        if (!shown.length) return;
        act = (act + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
        box.querySelectorAll('.opt').forEach((o, i) => o.classList.toggle('act', i === act));
        scrollAct();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (act >= 0 && shown[act]) pick(shown[act]);
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    });
    box.addEventListener('mousedown', (e) => {
      const o = e.target.closest('.opt');
      if (o) { e.preventDefault(); pick(shown[+o.dataset.i]); }
    });
    input.addEventListener('blur', () => setTimeout(() => {
      close();
      if (def && !input.value.trim()) input.value = def;
      save();
    }, 150));
    const c = { close };
    combos.push(c);
    return c;
  }
  const closeList = () => combos.forEach((c) => c.close());

  makeCombo({ input: $('qacct'), box: $('qacctbox'), opts: acctOpts, valueKey: 'qpoAcct', def: '', minList: 1, noun: 'accounts',
    preferred: () => mode === 'inv' ? invoiceAccounts : [] });
  makeCombo({ input: $('qtaxv'), box: $('qtaxbox'), opts: taxOpts, valueKey: 'qpoTax', def: 'GST Applied', minList: 2, noun: 'tax options' });

  // Map a UOM from the quote (EA, LM, Roll...) to one of Nexvia's Measure options
  function matchMeasure(u) {
    return resolveMeasureLabel(u,measOpts.get())||measureCandidates(u)[0]||'';
  }

  // ----- open / close -----
  const openPanel = () => { $('qpo').style.display = 'block'; $('qpoBtn').style.display = 'none'; };
  const closePanel = () => { closeList(); $('qpo').style.display = 'none'; $('qpoBtn').style.display = 'block'; };
  $('qpoBtn').onclick = openPanel;
  $('qx').onclick = closePanel;
  $('qdbg').onclick = () => runBusy($('qdbg'), 'Checking grid…', debug);
  $('qclear').onclick = () => runBusy($('qclear'), 'Clearing log…', () => { $('qlog').textContent = ''; });

  // Click outside the panel (or press Esc) closes it - ignored while working
  document.addEventListener('mousedown', (e) => {
    if (!e.isTrusted || busy) return;
    if ($('qpo').style.display !== 'block') return;
    if (panel.contains(e.target)) return;
    closePanel();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !busy && $('qpo').style.display === 'block') closePanel();
  });

  // ----- quote lines table -----
  function measureCell(it) {
    const list = measOpts.get();
    if (!list.length) return `<input data-k="measure" value="${esc(it.measure)}" placeholder="Default">`;
    const opts = [...list];
    if (it.measure && !opts.includes(it.measure)) opts.unshift(it.measure);
    return `<select data-k="measure" title="${esc(it.measure || 'Nexvia default')}">` +
      `<option value="">Default</option>` +
      opts.map((o) => `<option value="${esc(o)}"${o === it.measure ? ' selected' : ''}>${esc(o)}</option>`).join('') +
      `</select>`;
  }
  function render() {
    const t = $('qtbl');
    t.innerHTML = '<tr><th>Description</th><th style="width:110px">Measure</th><th style="width:62px">Qty</th>' +
      '<th style="width:80px">Unit $</th><th class="amt" style="width:90px">Amount</th><th style="width:22px"></th></tr>';
    let sum = 0, checks = 0;
    items.forEach((it, i) => {
      const amt = r2(it.quantity * it.unitCost); sum += amt;
      const tr = document.createElement('tr');
      if (it.check !== 'ok') { tr.className = 'check'; checks++; }
      tr.innerHTML = `<td><input data-k="description" value="${esc(it.description)}" title="${esc(it.description)}">${it.supplierRef ? `<small>Ref: ${esc(it.supplierRef)}${it.sourceName?' · '+esc(it.sourceName):''}</small>` : ''}${it.ocrReviewNote ? `<small class="warn">${esc(it.ocrReviewNote)}</small>` : ''}${it.tax ? `<small>${esc(it.tax)} · ${gstSourceLabel(it)} ${money(it.gstAmount)}</small>` : ''}</td>
        <td>${measureCell(it)}</td>
        <td><input data-k="quantity" value="${it.quantity}"></td>
        <td><input data-k="unitCost" value="${it.unitCost}"></td>
        <td class="amt">${money(amt)}</td><td><span class="del" title="Remove line" data-del>✕</span></td>`;
      tr.querySelectorAll('input, select').forEach((inp) => inp.onchange = () => {
        const k = inp.dataset.k;
        it[k] = (k === 'quantity' || k === 'unitCost') ? num(inp.value) : inp.value;
        it.check = 'ok'; render();
      });
      tr.querySelector('[data-del]').onclick = () => { items.splice(i, 1); render(); };
      t.appendChild(tr);
    });
    $('qtot').innerHTML = `<span>${items.length} line${items.length === 1 ? '' : 's'}` +
      (checks ? ` · <span class="warn">${checks} to check (yellow)</span>` : '') +
      `</span><span>Total ex GST <b>${money(sum)}</b></span>`;
    $('qlines').style.display = items.length ? 'block' : 'none';
    $('qhint').style.display = items.length ? 'none' : 'block';
  }

  // ----- invoice comparison table -----
  const LABEL = { keep:'Keep existing', conflict:'Review duplicate ref', same: 'Same', changed: 'Changed', new: 'Not on PO', missing: 'Not on invoice' };
  function renderCmp() {
    const t = $('qctbl');
    t.innerHTML = '<tr><th style="width:24px"></th><th>Description</th><th class="amt">Qty</th>' +
      '<th class="amt">Unit $</th><th class="amt">Amount</th><th>Status</th></tr>';
    let poSum = 0, invSum = 0, nChg = 0, nMissing = 0;
    cmp.forEach((r) => {
      const desc = r.inv ? r.inv.description : r.po.description;
      if (r.po && !isNaN(r.po.amount)) poSum += r.po.amount;
      if (r.inv) invSum += r.invAmt;
      if ((r.status === 'changed' || r.status === 'new') && (!r.append || r.apply)) nChg++;
      if (r.status === 'missing') nMissing++;
      const cell = (oldV, newV, fmt) => {
        if (!r.po) return fmt(newV);
        if (!r.inv) return fmt(oldV);
        const diff = !cents(oldV, newV);
        return diff ? `<span class="old">${fmt(oldV)}</span><span class="chg">${fmt(newV)}</span>` : fmt(newV);
      };
      const q = (v) => isNaN(v) ? '-' : String(+v);
      const tr = document.createElement('tr');
      if (r.status === 'same') tr.className = 'dim';
      const can = ['changed', 'new', 'missing'].includes(r.status);
      tr.innerHTML = `<td>${can ? `<input type="checkbox" title="${r.status === 'missing' ? 'Delete this PO line' : 'Apply this change'}" ${r.apply ? 'checked' : ''}>` : ''}</td>
        <td><div class="desc" title="${esc(desc)}">${esc(desc)}</div>${r.inv?.supplierRef ? `<small>Ref: ${esc(r.inv.supplierRef)}${r.inv.sourceName?' · '+esc(r.inv.sourceName):''}</small>` : ''}${r.inv?.ocrReviewNote ? `<small class="warn">${esc(r.inv.ocrReviewNote)}</small>` : ''}${r.inv?.tax ? `<small>${esc(r.inv.tax)} · ${gstSourceLabel(r.inv)} ${money(r.inv.gstAmount)}</small>` : ''}</td>
        <td class="amt">${cell(r.po && r.po.quantity, r.inv && r.inv.quantity, q)}</td>
        <td class="amt">${cell(r.po && r.po.unitCost, r.inv && unitFor(r.inv, r.invAmt), money)}</td>
        <td class="amt">${cell(r.po && r.po.amount, r.invAmt, money)}</td>
        <td><span class="badge b-${r.status}">${r.append&&r.status==='same'?'Already on PO':LABEL[r.status]}</span></td>`;
      const cbx = tr.querySelector('input[type=checkbox]');
      if (cbx) cbx.onchange = () => { r.apply = cbx.checked; if(r.append)renderCmp(); };
      t.appendChild(tr);
    });
    const append=cmp.some(r=>r.append);
    if(append)invSum=poSum+cmp.filter(r=>r.status==='new'&&r.apply).reduce((sum,r)=>sum+r.invAmt,0);
    const d = r2(invSum - poSum);
    const summary = [];
    if (nChg) summary.push(`${nChg} line(s) to ${append?'add':'change'}`);
    if(append)summary.push('Existing PO lines retained');
    if(cmp.some(r=>r.status==='conflict'))summary.push('Review duplicate invoice references before applying');
    if (nMissing) summary.push(`${nMissing} not on invoice - untick to keep`);
    $('qctot').innerHTML = `<span>${summary.length ? `<span class="warn">${summary.join(' · ')}</span>` : 'PO already matches the invoice ✓'}</span>` +
      `<span>PO ${money(r2(poSum))} → ${append?'After additions':'Invoice'} <b>${money(r2(invSum))}</b> <span class="${d ? 'chg' : ''}">(${d >= 0 ? '+' : ''}${money(d)})</span></span>`;
    $('qapply').style.display = nChg || nMissing ? 'block' : 'none';
    $('qapply').textContent=append?'Add ticked invoice lines':'Apply ticked changes';
    $('qcmp').style.display = 'block';
    $('qhint').style.display = 'none';
  }

  async function layoutRequest(action,extra={}) {
    const endpoint=nasEndpoint($('qserviceurl').value.trim()),token=$('qservicetoken').value.trim();
    if(token.length<32||/^sk-/.test(token))throw new Error('Enter your saved NAS service URL and proxy token first.');
    const body=JSON.stringify({protocolVersion:1,action,...extra});
    if(body.length>750000)throw new Error('This document is too large for saved layout matching. Use a smaller one-page document.');
    const response=await fetch(new URL('/templates',endpoint).href,{method:'POST',credentials:'omit',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},signal:AbortSignal.timeout(20000),body});
    const raw=await response.text();if(raw.length>1000000)throw new Error('Saved layout response is too large');
    let result;try{result=JSON.parse(raw);}catch{throw new Error('Saved layout service returned invalid JSON');}
    if(!response.ok){const error=new Error(typeof result.error==='string'?result.error.slice(0,500):'Saved layout service returned HTTP '+response.status);error.status=response.status;throw error;}
    if(result.protocolVersion!==1)throw new Error('Saved layout protocol mismatch');return result;
  }

  async function tryLearnedLayout(all) {
    if(!$('quselearned')?.checked)return null;
    if(new Set(all.map(i=>i.page)).size!==1){log('Saved layouts support one page. Reading this document with the standard supplier parsers.');return null;}
    try{
      const result=await layoutRequest('match',{items:all});
      if(!result.match){if(result.knownSupplier){const error=new Error('This supplier has saved layouts, but none passed the layout and total checks. Review the PDF and paste its item lines, or update the supplier parser.');error.layoutReviewRequired=true;throw error;}return null;}
      // Reapply the declarative rules to this PDF locally. Never trust stored
      // sample amounts or execute server-provided parsing code.
      let lines;try{lines=applyTemplate(result.match.template,all);}catch{const error=new Error('Saved layout did not pass local validation. Review the PDF and paste its item lines, or update the supplier parser.');error.layoutReviewRequired=true;throw error;}
      log('Read using saved layout '+result.match.name+'. Reconciled quantities, net, GST and total locally. Review the preview before adding.');
      return lines;
    }catch(error){if(error.layoutReviewRequired||error.status===422)throw error;log('Saved layout was not used: '+error.message+'. Trying the standard parser.');return null;}
  }

  async function showSavedLayouts() {
    const box=$('qlayoutlist');box.textContent='Loading saved layouts…';
    try{
      const result=await layoutRequest('list');box.textContent='';
      if(!Array.isArray(result.templates))throw new Error('Invalid saved layout list');
      if(!result.templates.length){box.textContent='No saved layouts yet.';return;}
      for(const layout of result.templates){
        const row=document.createElement('div'),label=document.createElement('span'),button=document.createElement('button');
        label.textContent=layout.name+' · ABN '+layout.abn+' ';button.textContent='Delete layout';button.className='ghost';button.type='button';
        button.onclick=()=>runBusy(button,'Deleting…',async()=>{await layoutRequest('delete',{id:layout.id});await showSavedLayouts();});
        const details=document.createElement('details'),summary=document.createElement('summary'),rules=document.createElement('pre');summary.textContent='View saved rules';rules.textContent=JSON.stringify(validateTemplate(layout.template),null,2);details.append(summary,rules);row.append(label,button,details);box.append(row);
      }
    }catch(error){box.textContent=error.message;}
  }

  // Legacy qpoAi storage keys retain the existing NAS URL and service token.
  function saveNasSettings() {
    const endpoint=nasEndpoint($('qserviceurl').value.trim()),token=$('qservicetoken').value.trim();
    if(token.length<32||/^sk-/.test(token))throw new Error('Enter your proxy access token (32+ characters), not a provider API key.');
    const remember=$('qserviceremember').checked;
    try {
      localStorage.setItem('qpoAiEndpoint',endpoint);
      sessionStorage.setItem('qpoAiProxyToken',token);
      if(remember)localStorage.setItem('qpoAiProxyToken',token);
      else localStorage.removeItem('qpoAiProxyToken');
      localStorage.setItem('qpoAiRememberToken',remember?'1':'0');
      try{localStorage.removeItem('qpoAiShareConsentEndpoint');}catch{}
    } catch { throw new Error('The browser blocked saving NAS settings. Allow site storage for Nexvia and retry.'); }
    return {endpoint,token};
  }

  function loadNasSettings() {
    try {
      $('qserviceurl').value=localStorage.getItem('qpoAiEndpoint')||'';
      const remember=localStorage.getItem('qpoAiRememberToken')==='1';
      $('qserviceremember').checked=remember;
      try{localStorage.removeItem('qpoAiShareConsentEndpoint');}catch{}
      $('qservicetoken').value=(remember?localStorage.getItem('qpoAiProxyToken'):sessionStorage.getItem('qpoAiProxyToken'))||'';
    } catch { log('Browser storage is unavailable. NAS settings cannot be restored.'); }
  }

  async function readDoc() {
    const files=Array.from($('qfile').files);
    if(files.length<=1)return readSingleDoc(files[0],$('qtext').value);
    if(!checkSupplierRef())throw new Error('Complete the Supplier Ref for every selected PDF first.');
    const refs=documentReferences(),seen=new Set(),out=[];
    for(let index=0;index<files.length;index++){
      const file=files[index];
      if(!/\.pdf$/i.test(file.name))throw new Error('Choose PDF documents only: '+file.name);
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),v=>v.toString(16).padStart(2,'0')).join('');
      if(seen.has(hash))throw new Error('The same PDF was selected more than once: '+file.name+'. Remove the duplicate before reading again.');
      seen.add(hash);log('Reading document '+(index+1)+'/'+files.length+': '+file.name);
      const lines=await readSingleDoc(file,'');
      if(!lines?.length)throw new Error('No items were read from '+file.name+'. No batch preview was kept.');
      lines.forEach(line=>out.push({...line,supplierRef:refs[index].reference,sourceName:file.name}));
    }
    if($('qtext').value.trim()){
      const lines=await readSingleDoc(null,$('qtext').value);
      lines.forEach(line=>out.push({...line,supplierRef:$('qref').value.trim(),sourceName:'Pasted lines'}));
    }
    log('Read '+files.length+' PDFs into one batch: '+out.length+' line(s). Each document keeps its own supplier reference.');
    return out;
  }

  async function readSingleDoc(f, pastedText) {
    let incGst = false;
    let usedOcr = false;
    let lines = [];
    let fromPdf = null;
    if (f) {
      const all = await pdfToItems(f);
      usedOcr = !!all.ocr;
      // "incl. GST" shown on its own (e.g. under the total) and no separate GST/tax amount line
      incGst = all.some((i) => /^inc(l(uding|\.)?)?\.?\s*gst\.?$/i.test(i.s)) &&
        !all.some((i) => /^(total\s*)?(gst|tax)(\s*10%)?:?$/i.test(i.s));
      fromPdf = await readKingsBayReceipt(all, f);
      if (!fromPdf) fromPdf = parseBakerPackagingInvoice(all);
      if (!fromPdf) fromPdf = parseBakersCoQuote(all);
      if (!fromPdf) fromPdf = parseAsapElectricalInvoice(all);
      if (!fromPdf) fromPdf = parseMiddayAluminium(all);
      if (!fromPdf) fromPdf = parseMetrixInvoice(all);
      if (!fromPdf) fromPdf = parseIntegrityDoorInvoice(all);
      if (!fromPdf) fromPdf = parseQLeaveInvoice(all);
      if (!fromPdf) fromPdf = parseLakesidePowderInvoice(all);
      if (!fromPdf) fromPdf = parseAisInvoice(all);
      if (!fromPdf) fromPdf = parseAlspecQuote(all);
      if (!fromPdf) fromPdf = parseMulticamEstimate(all);
      if (!fromPdf) fromPdf = parseWebforgeLocker(all);
      if (!fromPdf) fromPdf = parseDuluxInvoice(all);
      if (!fromPdf) fromPdf = parseSydneyTools(all);
      if (!fromPdf) fromPdf = parseCoatesHireInvoice(all);
      if (!fromPdf) fromPdf = parseTradeToolsInvoice(all);
      if (!fromPdf) fromPdf = parseCsrGyprockProforma(all);
      if (!fromPdf) fromPdf = parseCsrGyprockInvoice(all);
      if (!fromPdf) fromPdf = parseCapralOrderAcknowledgement(all);
      if (!fromPdf) fromPdf = parseKnotwoodInvoice(all);
      if (!fromPdf) fromPdf = await readNutBoltOrder(all, f);
      if (!fromPdf) fromPdf = parseEastCoast(all);
      if (!fromPdf) fromPdf = parseK1Invoice(all);
      if (!fromPdf) fromPdf = await readAusdirectRentalQuote(all, f);
      if (!fromPdf) fromPdf = parseStageOneInvoice(all);
      if (!fromPdf) fromPdf = parseHeight4HireQuote(all);
      if (!fromPdf) fromPdf = parseHeight4HireInvoice(all);
      if (!fromPdf) fromPdf = await tryLearnedLayout(all);
      if (!fromPdf) fromPdf = parseAfsQuote(all);
      if (!fromPdf) fromPdf = parseJaspaQuote(all);
      if (!fromPdf) fromPdf = parseAisQuote(all);
      if (!fromPdf) fromPdf = parseMulticamProForma(all);
      if (!fromPdf) fromPdf = parseAustainInvoice(all);
      if (!fromPdf) fromPdf = parseAustainQuote(all);
      if (!fromPdf) fromPdf = parseAllAboutLifting(all);
      if (!fromPdf) fromPdf = parseBydAspleyService(all);
      if (!fromPdf) fromPdf = parsePremierScaffolds(all);
      if (!fromPdf) fromPdf = parseJobfit(all);
      if (!fromPdf) fromPdf = parseMainfreight(all);
      if (!fromPdf) fromPdf = parseOfficeworks(all);
      if (!fromPdf) fromPdf = parseCapralInvoice(all);
      if (!fromPdf) fromPdf = parseVelocityService(all);
      if (!fromPdf) fromPdf = parseOrderAcknowledgement(all);
      if (!fromPdf) fromPdf = parseAreaPriceTable(all);
      if (!fromPdf) fromPdf = parseGstAmountTable(all);
      if (!fromPdf) fromPdf = parseHireTable(all);
      if (!fromPdf) {
        fromPdf = parseAmountTable(all);
        if (fromPdf) log('Read Description / Amount service lines as quantity 1 per charge. Check these lump-sum lines against the PDF.');
      }
      if (!fromPdf) {
        fromPdf = parseDeliveryTable(all);
        if (fromPdf) log('Read PDF using its Product Description / Total Quantity / Pricing Unit / Rate / Total columns.');
      }
      if (!fromPdf) {
        fromPdf = parseLineBlocks(all);
        if (fromPdf) log('Read PDF as a line-numbered quote (Sales Qty / Unit Pr / Line Amount).');
      }
      if (!fromPdf) { fromPdf = parseColumnar(all); if (fromPdf) log('Read PDF using its Qty / Description / Amount columns.'); }
      if (!fromPdf) { fromPdf = parseTable(all); if (fromPdf) log('Read PDF as a table (one row per item).'); }
      if (!fromPdf) {
        if (usedOcr) throw new Error('OCR read this scan but could not identify its item table. Clear the PDF and paste the item lines manually.');
        lines = await pdfToLines(f); log('Read PDF line by line - please check the lines carefully.');
      }
    }
    if (pastedText.trim()) lines = lines.concat(pastedText.split(/\r?\n/));
    if (!fromPdf && !lines.length) return null;
    const res = (fromPdf || []).concat(lines.length ? parseLines(lines) : []);
    if (!res.length) throw new Error('No line items could be read. Check the PDF layout, or clear the PDF and paste the item lines manually.');
    if (usedOcr) {
      res.forEach((it) => { it.check = 'check'; });
      log('OCR result: check every description, quantity, price and total against the PDF before applying.');
    }
    if (f && fromPdf && incGst) {
      const inclusiveLines=res.filter((it) => !Number.isFinite(it.gstAmount));
      inclusiveLines.forEach((it) => {
        const amt = !isNaN(it.amount) ? it.amount : it.quantity * it.unitCost;
        it.amount = r2(amt / 1.1);
        it.unitCost = it.quantity ? +(amt / 1.1 / it.quantity).toFixed(4) : it.amount;
      });
      if (inclusiveLines.length) log('Prices on this PDF include GST - converted to ex GST (÷ 1.1).');
    }
    return res;
  }

  function clearReadPreview() {
    if($('qroundingnotice')){$('qroundingnotice').textContent='';$('qroundingnotice').style.display='none';}
    if($('qreceipttax'))$('qreceipttax').style.display='none';
    if($('qreceipttaxnotice')){$('qreceipttaxnotice').textContent='';$('qreceipttaxnotice').style.display='none';}
    pendingReceiptTaxHash = '';
    items = []; cmp = [];
    $('qlines').style.display = 'none'; $('qcmp').style.display = 'none';
    $('qapply').style.display = 'none'; $('qhint').style.display = 'block';
  }

  let pendingReceiptTaxHash = '';
  function chooseReceiptTax(treatment) {
    if (busy || !pendingReceiptTaxHash) return;
    setReceiptTaxChoice(pendingReceiptTaxHash, treatment);
    $('qparse').click();
  }
  $('qreceiptgst').onclick = () => chooseReceiptTax('gst-included');
  $('qreceiptnogst').onclick = () => chooseReceiptTax('no-gst');
  $('qrounding').onchange=()=>clearReadPreview();
  $('qparse').onclick = () => runBusy($('qparse'), mode === 'new' ? 'Reading quote…' : 'Comparing PO…', async () => {
    clearReadPreview();
    try {
      if(mode==='inv' && $('qinvoiceAction').value==='match' && $('qfile').files.length>1)throw new Error('Use Add invoices to combine multiple PDFs. Match PO compares one document at a time.');
      const append=mode==='inv'&&$('qinvoiceAction').value==='append';
      if(append&&!checkSupplierRef())return;
      const got = await readDoc();
      if (!got) return toast('Choose a PDF or paste some lines first', false);
      if($('qroundingnotice')){const notes=[...new Set(got.flatMap(i=>[i.roundingNote,i.taxReviewNote]).filter(Boolean))];$('qroundingnotice').textContent=notes.join(' ');$('qroundingnotice').style.display=notes.length?'block':'none';}
      if($('qreceipttaxnotice')){const notes=[...new Set(got.map(i=>i.taxTreatmentNote).filter(Boolean))];$('qreceipttaxnotice').textContent=notes.join(' ');$('qreceipttaxnotice').style.display=notes.length?'block':'none';}
      // Both quote imports and invoice additions must use Nexvia's labels.
      // Refresh from the live PO so a cached list cannot keep an old unit name.
      if (got.some((it) => it.measure)) {
        await measOpts.load();
        got.forEach((it) => { it.measure = matchMeasure(it.measure); });
      }
      if (mode === 'new') {
        items = got;
        $('qstart').value = 1;
        log(`Found ${items.length} line item(s). Check them against the quote, then click "Add lines".`);
        render();
      } else {
        if (!got.length) return toast('No invoice lines could be read. Check the document before comparing.', false);
        const po = readPoLines();
        if (!po.length && !append) return toast('No lines found on this PO', false);
        syncInvoiceAccount(po, true);
        syncInvoiceBreakdown(po, true);
        if(append)got.forEach(it=>{it.supplierRef=it.supplierRef||$('qref').value.trim();});
        cmp = append?compareAppendInvoice(got,po):compareInvoice(got, po);
        const c = (s) => cmp.filter((r) => r.status === s).length;
        log(`Invoice: ${got.length} line(s). PO: ${po.length} line(s). ${c('same')} same, ${c('changed')} changed, ${c('new')} not on PO, ${c('missing')} not on invoice.`);
        if(append)log('Add invoices: '+c('new')+' new line(s), '+c('same')+' already on PO, '+c('conflict')+' conflict(s). All existing PO lines are retained.');
        else if (!c('same') && !c('changed')) {
          log('No product-code matches found. Invoice lines are selected for addition and existing PO lines for deletion. Untick any existing lines you want to keep.');
          log('Existing PO codes: ' + po.map((line) => codeOf(line.description)).join(', '));
        }
        renderCmp();
      }
    } catch (e) {
      clearReadPreview();
      if (e.receiptTaxRequired && e.receiptTaxHash) {
        pendingReceiptTaxHash = e.receiptTaxHash;
        const receipt = e.receiptTaxRequired;
        $('qreceipttaxprompt').textContent = (receipt.supplier || 'This receipt') + ' — receipt ' + receipt.receiptNumber + ', ' + money(receipt.grossAmount) + '. The PDF does not state GST. Choose the confirmed tax treatment to prepare its line.';
        $('qreceipttax').style.display = 'block';
        log('Receipt tax confirmation needed: ' + e.message);
        return;
      }
      log('Read error: ' + e.message);
    }
  });

  loadNasSettings();
  $('quselearned').checked = localStorage.getItem('qpoUseLearnedLayouts')==='1';
  $('quselearned').onchange = () => localStorage.setItem('qpoUseLearnedLayouts',$('quselearned').checked?'1':'0');
  $('qlayoutmanage').onclick = () => runBusy($('qlayoutmanage'),'Loading…',showSavedLayouts);
  $('qservicesave').onclick = () => {
    if(busy)return;
    try { saveNasSettings(); toast($('qserviceremember').checked?'NAS settings saved on this device.':'NAS URL saved; access token saved for this tab.'); }
    catch(error){toast(error.message,false);}
  };
  async function runBusy(btn, label, fn) {
    if (busy) return;
    busy = true;
    const txt = btn.textContent;
    const previousBusy = btn.getAttribute('aria-busy');
    const controls = [...panel.querySelectorAll('input, textarea, select, button')]
      .map((el) => ({ el, disabled: el.disabled }));
    controls.forEach(({ el }) => { el.disabled = true; });
    btn.disabled = true; btn.textContent = label;
    btn.classList.add('is-loading'); btn.setAttribute('aria-busy', 'true');
    try { await fn(); }
    catch (e) { log('ERROR: ' + e.message); toast('✕ Action stopped - see the log', false); }
    finally {
      busy = false;
      controls.forEach(({ el, disabled }) => { el.disabled = disabled; });
      btn.textContent = txt;
      btn.classList.remove('is-loading');
      if (previousBusy == null) btn.removeAttribute('aria-busy');
      else btn.setAttribute('aria-busy', previousBusy);
    }
  }

  $('qgo').onclick = () => {
    if (busy || !checkSupplierRef() || !checkAcct()) return;
    return runBusy($('qgo'), 'Uploading / adding…', async () => {
      const error=validationError();if(error){log('Fix the existing Nexvia validation error first: '+error);return;}
      if(!items.some(i=>i.description)){log('Read and review the PDF before adding lines.');return;}
      preflightPoWorkflow();
      if(items.some(i=>i.roundingNote))await validateAdjustedLines(items);
      const saveFiles=$('qattach').checked?Array.from($('qfile').files):[];
      if (saveFiles.length) {
        if(uploadedPoFiles(saveFiles))log('Selected PDF(s) are already attached; continuing without another upload.');
        else{
          if (!(await attachFile())) { log('Stopped before adding lines: the requested PDF upload could not be started.'); return; }
          log('PDF upload started first. Adding PO lines while Nexvia uploads the PDF(s).');
        }
      }
      const ok = await pushToNexvia(items.filter((i) => i.description));
      if (!ok) { if(saveFiles.length)log('PO line import was not completed. The PDF may already be attached; review the PO before retrying. No automatic save was attempted.'); return; }
      await autoSavePoAfterChecks(saveFiles);
    });
  };

  $('qapply').onclick = () => {
    if (busy || !checkSupplierRef()) return;
    const todo=cmp.filter(r=>r.apply&&['new','changed','missing'].includes(r.status));
    if(!todo.length){toast('Nothing ticked to change',false);return;}
    if(cmp.some(r=>r.status==='conflict')){log('Review invoice conflicts before uploading or changing the PO.');return;}
    if(todo.some(r=>r.status==='new')&&!checkAcct())return;
    return runBusy($('qapply'), 'Uploading / updating…', async () => {
      const error=validationError();if(error){log('Fix the existing Nexvia validation error first: '+error);return;}
      preflightPoWorkflow();
      const invoice = cmp.filter((r) => r.inv).map((r) => r.inv);
      if(invoice.some(i=>i.roundingNote))await validateAdjustedLines(invoice);
      const saveFiles=$('qattach').checked?Array.from($('qfile').files):[];
      if (saveFiles.length) {
        if(uploadedPoFiles(saveFiles))log('Selected PDF(s) are already attached; continuing without another upload.');
        else{
          if (!(await attachFile())) { log('Stopped before changing lines: the requested PDF upload could not be started.'); return; }
          log('PDF upload started first. Updating PO lines while Nexvia uploads the PDF(s).');
        }
      }
      if (!(await applyInvoice(cmp))) { if(saveFiles.length)log('PO line update was not completed. The PDF may already be attached; review the PO before retrying. No automatic save was attempted.'); return; }
      // Recheck against the current PO before attempting its final save.
      cmp = $('qinvoiceAction').value==='append'?compareAppendInvoice(invoice,readPoLines()):compareInvoice(invoice, readPoLines()); renderCmp();
      await autoSavePoAfterChecks(saveFiles);
    });
  };

  initPoSave(runBusy);
  setMode(mode);
  console.log('[Quote→PO] v2.52 button added');
  }

  // Show the button on any Nexvia page that has the PO line grid.
  // Re-adds it if Nexvia redraws the page.
  const onPoPage = () => document.body && document.body.textContent.includes(CFG.addRowText);
  setInterval(() => {
    try {
      if (!document.getElementById('qpoRoot') && onPoPage()) mount();
    } catch (e) { console.error('[Quote→PO] mount error', e); }
  }, 1000);

  // Ctrl+Alt+Q opens the panel even if the button is hidden behind something
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.altKey && e.key.toLowerCase() === 'q') {
      if (!document.getElementById('qpoRoot')) mount();
      $('qpo').style.display = 'block'; $('qpoBtn').style.display = 'none';
    }
  });
  console.log('[Quote→PO] v2.52 loaded');
})();
