const pdfParse = require('pdf-parse');

const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

// pdf-parse's default renderer concatenates text items on the same line with
// no separator, so a narration ending in digits (e.g. a UPI ref "...REF1234")
// fused with the amount ("1,500.00") into one bogus number. renderPage joins
// same-line items with a tab instead, so the amount is always its own
// tab-delimited field. Otherwise identical to pdf-parse's default render_page.
function renderPage(pageData) {
  return pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
    .then((textContent) => {
      let lastY;
      let text = '';
      for (const item of textContent.items) {
        const y = item.transform[5];
        if (lastY === y || lastY === undefined) text += (text ? '\t' : '') + item.str;
        else text += '\n' + item.str;
        lastY = y;
      }
      return text;
    });
}

// Matches lines like: "05 Mar 26\tUPI-Example Cafe\t120.00\tD". The amount must
// start its own tab-delimited field (see renderPage).
const TXN_LINE = /^(\d{2})\s+([A-Za-z]{3})\s+(\d{2,4})\s*(.+?)\t\s*([\d,]+\.\d{2})\s*\t?\s*([DC])\s*$/;
// Undated charge printed directly under a dated one, e.g. the GST on EMI
// interest: "IGST DB @ 18.00%\t9.00\tD" right below
// "05 Mar 26\tINTEREST ON EMI\t50.00\tD". Takes the date of the line above.
const UNDATED_LINE = /^([^\t]+?)\t\s*([\d,]+\.\d{2})\s*\t?\s*([DC])\s*$/;

function toIsoDate(dd, mon, yy) {
  const mm = MONTHS[mon.toLowerCase()];
  if (!mm) return null;
  const year = yy.length === 2 ? 2000 + parseInt(yy, 10) : parseInt(yy, 10);
  return `${year}-${mm}-${dd}`;
}

async function detect(buffer) {
  try {
    const data = await pdfParse(buffer);
    return /SBI Card/i.test(data.text) && /TRANSACTIONS FOR/i.test(data.text);
  } catch {
    return false;
  }
}

// The "ACCOUNT SUMMARY" box's labels (Minimum Amount Due, Total Amount Due,
// Cash Limit, Credit Limit, Available Credit Limit, Available Cash Limit,
// Previous Balance, Total Outstanding, Payments/Reversals/Credits,
// Additions, Purchases & Other Debits, Fee/Taxes/Interest) and its values
// are NOT adjacent in pdf-parse's extraction order — same non-visual-order
// issue as the transaction blocks (see module comment). But the 9 values
// that DO render as one contiguous run of decimal-amount lines — right after
// the CKYC number and right before the statement-date/due-date lines —
// reliably line up 7th/8th in that run with "Payments, Reversals & other
// Credits" and "Purchases & Other Debits" respectively; confirmed against a
// real statement where those two values matched the parsed credit/debit sums
// exactly. The 9th is "Fee, Taxes & Interest Charges" (e.g. EMI interest and
// its GST), which appear as D lines too but aren't counted under Purchases.
// If a future statement's layout shifts this, we can no longer
// trust the mapping, so we refuse to guess and fail loudly instead.
function findAccountSummaryTotals(text) {
  const lines = text.split('\n').map((l) => l.trim());
  const ckycIdx = lines.findIndex((l) => /^\d{10,20}$/.test(l));
  if (ckycIdx < 0) return null;

  const amounts = [];
  let i = ckycIdx + 1;
  while (amounts.length < 9 && i < lines.length) {
    const line = lines[i];
    if (line === '') { i++; continue; }
    if (!/^[\d,]+\.\d{2}$/.test(line)) break;
    amounts.push(parseFloat(line.replace(/,/g, '')));
    i++;
  }
  if (amounts.length !== 9) return null;
  return { paymentsReversalsCredits: amounts[6], purchasesOtherDebits: amounts[7], feesTaxesInterest: amounts[8] };
}

async function parse(buffer, { filename } = {}) {
  const data = await pdfParse(buffer, { pagerender: renderPage });
  const text = data.text;

  // Credits and debits are listed in separate blocks, and pdf-parse doesn't keep
  // visual order, so scan everything before the footer section for txn-shaped lines.
  const endMarkerIdx = text.search(/SAVINGS AND BENEFITS SECTION/i);
  const body = endMarkerIdx > 0 ? text.slice(0, endMarkerIdx) : text;

  // Extract full card number tail e.g. "XXXX XXXX XXXX XX99"
  const cardMatch = text.match(/XXXX\s*XXXX\s*XXXX\s*XX(\d{2})/i);
  const last4 = cardMatch ? `XX${cardMatch[1]}` : 'UNKNOWN';

  const lines = body.split('\n');
  const transactions = [];
  let prevDate = null;
  for (const line of lines) {
    const m = line.match(TXN_LINE);
    const u = !m && prevDate ? line.match(UNDATED_LINE) : null;
    let date = null, narration, amountStr, drCr;
    if (m) {
      date = toIsoDate(m[1], m[2], m[3]);
      [, , , , narration, amountStr, drCr] = m;
    } else if (u) {
      date = prevDate;
      [, narration, amountStr, drCr] = u;
    }
    // Several undated charges can stack under one dated line (e.g. EMI interest,
    // then a forex markup, then IGST), so an undated match must keep the date
    // alive for the next line; only a non-matching line resets it.
    prevDate = date;
    // Guard against silently dropping a dated line with an amount that neither
    // regex understood (e.g. a new D/C-like suffix). EMI bookkeeping lines
    // ("FP EMI ... M" instalments, "TRANSFER TO MERCHANT EMI") are deliberately
    // skipped: the statement's own totals exclude them, and the underlying
    // purchase was already counted.
    if (!date && /^\d{2}\s+[A-Za-z]{3}\s+\d{2,4}\b.*\d\.\d{2}\s*\t?\s*[A-Za-z]?\s*$/.test(line) && !/EMI/i.test(line)) {
      throw new Error(`Unrecognised statement line, refusing to import rather than risk dropping a transaction: "${line.replace(/\t/g, ' ').trim()}"`);
    }
    if (!date) continue;
    const amount = parseFloat(amountStr.replace(/,/g, ''));
    if (isNaN(amount)) continue;

    transactions.push({
      date,
      narration: narration.trim(),
      amount,
      direction: drCr === 'C' ? 'credit' : 'debit',
      sourceFile: filename,
      accountHint: { kind: 'credit_card', last4, holder: null, bank: 'SBI' },
    });
  }

  const totals = findAccountSummaryTotals(text);
  if (!totals) {
    throw new Error('Could not find the Account Summary totals (Payments/Reversals/Credits, Purchases & Other Debits) to verify against — refusing to import, statement format may have changed');
  }
  const debitSum = transactions.filter((t) => t.direction === 'debit').reduce((a, t) => a + t.amount, 0);
  const creditSum = transactions.filter((t) => t.direction === 'credit').reduce((a, t) => a + t.amount, 0);
  if (Math.abs(creditSum - totals.paymentsReversalsCredits) > 0.01) {
    throw new Error(`Parsed credit total (₹${creditSum.toFixed(2)}) doesn't match the statement's Payments/Reversals/Credits total (₹${totals.paymentsReversalsCredits.toFixed(2)}) — a transaction may have been missed or misread, refusing to import`);
  }
  const expectedDebits = totals.purchasesOtherDebits + totals.feesTaxesInterest;
  if (Math.abs(debitSum - expectedDebits) > 0.01) {
    throw new Error(`Parsed debit total (₹${debitSum.toFixed(2)}) doesn't match the statement's Purchases & Other Debits + Fee/Taxes/Interest total (₹${expectedDebits.toFixed(2)}) — a transaction may have been missed or misread, refusing to import`);
  }

  return transactions;
}

module.exports = { detect, parse };
