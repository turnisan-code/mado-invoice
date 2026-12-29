// What issuing points out and never refuses: the rule (lib/utils/issue-checks.ts) and every place that asks
// before a number is taken — the issue dialog of the editor and the status menu, the lists' bulk dialog, and
// what Claude prepares for approval. The components and the PDF renderer behind Claude's actions do not load
// here, so those are read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { DOCUMENT_LIST_COLUMNS } from '@/lib/services/queries'
import { clientUidMissing, dueBeforeDate, dueOver, issueProblems, zeroRateUnexplained } from '@/lib/utils/issue-checks'

const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', file), 'utf8')

test('a due date before the document\'s own date is pointed out', () => {
  for (const [name, type, date, due, early] of [
    ['the year mistyped', 'invoice', '2026-12-28', '2026-01-11', true],
    ['the day before', 'invoice', '2026-12-28', '2026-12-27', true],
    ['due at once', 'invoice', '2026-12-28', '2026-12-28', false],
    ['an ordinary one', 'invoice', '2026-12-28', '2027-01-11', false],
    ['none typed: the terms fill it in', 'invoice', '2026-12-28', null, false],
    ['a quote valid until before its date', 'quote', '2026-12-28', '2026-01-11', true],
    ['an ordinary quote', 'quote', '2026-12-28', '2027-01-27', false],
    ['a credit note has none', 'credit_note', '2026-12-28', '2026-01-11', false],
  ] as const) assert.equal(dueBeforeDate(type, date, due), early, name)
})

test('an old draft that keeps its date and is due a day that is over by now is pointed out as well, once', () => {
  const today = '2026-12-28'
  for (const [name, type, date, due, over] of [
    ['four weeks old, due after two', 'invoice', '2026-12-01', '2026-12-15', true],
    ['due yesterday', 'invoice', '2026-12-13', '2026-12-27', true],
    ['due today', 'invoice', '2026-12-14', '2026-12-28', false],
    ['still two days', 'invoice', '2026-12-16', '2026-12-30', false],
    ['of today with an ordinary one', 'invoice', '2026-12-28', '2027-01-11', false],
    ['before its own date: that is said already', 'invoice', '2026-12-28', '2026-01-11', false],
    ['none typed: the terms fill it in', 'invoice', '2026-12-01', null, false],
    ['a quote valid until last week', 'quote', '2026-11-20', '2026-12-20', true],
    ['a credit note has none', 'credit_note', '2026-12-01', '2026-12-15', false],
  ] as const) {
    assert.equal(dueOver(type, date, due, today), over, name)
    assert.ok(!(over && dueBeforeDate(type, date, due)), name)
  }

  const dialog = read('components/forms/builder/IssueDialog.tsx')
  assert.match(dialog, /pastDue = !redated && !closed && dueOver\(type, draftDate, draftDue, today\(\)\) \? draftDue : null/)
  assert.match(dialog, /\{pastDue && \(\s*<p role="alert"[^>]*>\s*\{t\(type === 'quote' \? 'issueChecks\.validOver' : 'issueChecks\.dueOver'/)
  // Not when it is paid, accepted or rejected in the same step
  assert.match(read('components/layout/DocumentStatusBar.tsx'), /closed=\{!!issue && issue\.status !== 'sent'\}/)
  const bulk = read('components/lists/BulkIssue.tsx')
  assert.match(bulk, /over = paidDate === undefined \? drafts\.filter\(d => issuedOn\(d\) === d\.date && dueOver\(type, d\.date, d\.due_date, today\)\) : \[\]/)
  assert.match(bulk, /\{over\.length > 0 && \(\s*<p role="alert"/)
  assert.match(read('components/lists/InvoiceList.tsx'), /<BulkIssueNotice type="invoice" [^>]*paidDate=\{bulkConfirm === 'paid' \? paidDate : undefined\}/)
  assert.match(read('lib/services/issue.ts'), /due_over: dueOver\(d\.type, plan\.date, plan\.due, today\)/)
  assert.match(read('lib/mcp/actions/issue.ts'), /if \(d\.due_over && d\.due_date\) out\.push\(notice\(d\.type === 'quote' \? 'mcp\.approve\.notices\.validOver' : 'mcp\.approve\.notices\.dueOver'/)

  const t = makeT('de'), vars = { number: 'RE-2026-0043', due: '15.12.2026', clients: 'Beispiel GmbH' }
  assert.deepEqual([t('issueChecks.dueOver', vars), t('issueChecks.validOver', vars), t('views.bulkIssue.dueOver', vars), t('mcp.approve.notices.dueOver', vars)], [
    'Das Fälligkeitsdatum 15.12.2026 ist schon vorbei: Die Rechnung ist sofort überfällig.',
    '„Gültig bis 15.12.2026“ ist schon vorbei: Das Angebot ist sofort abgelaufen.',
    'Fälligkeitsdatum schon vorbei, also sofort überfällig: Beispiel GmbH',
    'RE-2026-0043: Das Fälligkeitsdatum 15.12.2026 ist schon vorbei, die Rechnung ist sofort überfällig.',
  ])
})

test('it is said wherever issuing asks, about the dates the document gets', () => {
  const dialog = read('components/forms/builder/IssueDialog.tsx')
  // Issued with today's date the due date is counted anew
  assert.match(dialog, /earlyDue = !redated && dueBeforeDate\(type, draftDate, draftDue\) \? draftDue : null/)
  assert.match(dialog, /\{earlyDue && \(\s*<p role="alert"[^>]*>\s*\{t\(type === 'quote' \? 'issueChecks\.validBeforeDate' : 'issueChecks\.dueBeforeDate'/)
  // An emptied date becomes today's, and only a due date that follows the terms comes along. An empty due date is the one
  // the terms give for the date: of an old draft that keeps its own, it can be over as well
  assert.match(read('components/forms/DocumentBuilder.tsx'), /draftDue=\{!date && editor\.dueFollows \? null : dueDate \|\| addDays\(date \|\| today\(\), termDays\(type, settings, client\)\)\}/)
  const menu = read('components/layout/DocumentStatusBar.tsx')
  assert.match(menu, /\.select\('date, due_date, /)
  assert.match(menu, /const terms = termDays\(type, [^\n]*, client\)\s/)
  assert.match(menu, /draftDue: d\.due_date \?\? addDays\(d\.date, terms\),/)
  assert.match(menu, /draftDue=\{issue\?\.draftDue \?\? null\}/)
  const bulk = read('components/lists/BulkIssue.tsx')
  assert.match(bulk, /dueBefore = drafts\.filter\(d => issuedOn\(d\) === d\.date && dueBeforeDate\(type, d\.date, d\.due_date\)\)/)
  assert.match(bulk, /\{dueBefore\.length > 0 && \(\s*<p role="alert"/)
  assert.match(read('lib/services/issue.ts'), /due_before_date: dueBeforeDate\(d\.type, plan\.date, plan\.due\)/)
  assert.match(read('lib/mcp/actions/issue.ts'), /if \(d\.due_before_date && d\.due_date\) \{\s*out\.push\(notice\(d\.type === 'quote' \? 'mcp\.approve\.notices\.validBeforeDate' : 'mcp\.approve\.notices\.dueBeforeDate'/)

  const t = makeT('de'), vars = { number: 'RE-2026-0043', due: '11.01.2026', date: '28.12.2026', clients: 'Beispiel GmbH' }
  assert.deepEqual([t('issueChecks.dueBeforeDate', vars), t('issueChecks.validBeforeDate', vars), t('views.bulkIssue.dueBefore', vars), t('mcp.approve.notices.dueBeforeDate', vars)], [
    'Das Fälligkeitsdatum 11.01.2026 liegt vor dem Rechnungsdatum. Trotzdem ausstellen?',
    '„Gültig bis 11.01.2026“ liegt vor dem Angebotsdatum. Trotzdem ausstellen?',
    'Fälligkeitsdatum vor dem Rechnungsdatum: Beispiel GmbH',
    'RE-2026-0043: Das Fälligkeitsdatum 11.01.2026 liegt vor dem Rechnungsdatum 28.12.2026.',
  ])
})

const line = (unit_price: number, over: object = {}) => ({
  line_type: 'item', sort_order: 0, description: 'Musikproduktion', quantity: 1, unit_price, vat_rate: 20 as const, service_date: null, ...over,
})
const business = { name: 'Anna Beispiel', company: 'Beispiel GmbH', uid_number: null, country: 'AT' }

test('a business without its UID is pointed out on an invoice of more than 10,000 € with Austrian VAT, and nothing is refused', () => {
  // An advance invoice was billed before: the final invoice states the whole service and deducts it
  const final = (whole: number, billed: number) => [line(whole), line(-billed, { line_type: 'deduction', sort_order: 1 })]
  for (const [name, over, missing] of [
    ['14,400 €', {}, true],
    ['a client from before the tax treatment was kept', { taxTreatment: null }, true],
    ['a UID of blanks', { client: { ...business, uid_number: '  ' } }, true],
    ['one cent above 10,000 €', { items: [line(8333.34)] }, true],
    ['10,000 € to the cent', { items: [line(8333.33)] }, false],
    ['an ordinary invoice', { items: [line(100)] }, false],
    ['a discount takes it below', { discount: { type: 'percent', value: 40 } }, false],
    ['a final invoice of 18,000 € with 8,400 € left to pay', { items: final(15000, 8000) }, true],
    ['the same with a discount: 9,000 € for the whole service', { items: final(15000, 2000), discount: { type: 'percent', value: 50 } }, false],
    ['a final invoice of 9,600 €', { items: final(8000, 4000) }, false],
    ['the UID is there', { client: { ...business, uid_number: 'ATU87654321' } }, false],
    ['a private client', { client: { ...business, company: null } }, false],
    ['no client yet', { client: undefined }, false],
    ['reverse charge: refused without one', { taxTreatment: 'eu_reverse_charge' }, false],
    ['outside the EU', { taxTreatment: 'non_eu' }, false],
    ['a quote', { type: 'quote' }, false],
    ['a credit note', { type: 'credit_note' }, false],
  ] as const) assert.equal(clientUidMissing({ type: 'invoice', items: [line(12000)], discount: null, taxTreatment: 'at_vat', client: business, ...over }), missing, name)

  assert.deepEqual(issueProblems({
    type: 'invoice', currency: 'EUR', taxTreatment: 'at_vat', serviceDate: '2026-12-20', serviceDateEnd: null, isStorno: false, client: business, items: [line(12000)],
    settings: { company_name: 'Studio Muster', address_line1: 'Gasse 1', zip: '1010', city: 'Wien', uid_number: 'ATU12345678', iban: 'AT611904300234573201' },
  }), [])
})

test('the missing UID is said wherever issuing asks, with the client it belongs to', () => {
  assert.match(read('components/forms/builder/IssueDialog.tsx'), /\{uidMissing && \(\s*<p role="alert"[^>]*>\{t\('issueChecks\.clientUid', \{ clients: uidMissing \}\)\}/)
  assert.match(read('components/forms/DocumentBuilder.tsx'), /uidMissing=\{clientUidMissing\(\{ type, items: lines, discount: documentDiscount\(form\), taxTreatment, client \}\) \? clientDisplayName\(client\) : null\}/)
  const menu = read('components/layout/DocumentStatusBar.tsx')
  assert.match(menu, /uidMissing: clientUidMissing\(\{ type, items, discount, taxTreatment: d\.tax_treatment, client \}\) \? clientDisplayName\(client\) : null,/)
  assert.match(menu, /uidMissing=\{issue\?\.uidMissing \?\? null\}/)
  // The rows and the draft the rule reads carry the client's UID: one that is not read would look like one that is missing
  assert.match(menu, /clients\(name, company, uid_number, payment_days\)/)
  assert.match(DOCUMENT_LIST_COLUMNS.invoice, /clients\(name, company, uid_number\)/)
  const bulk = read('components/lists/BulkIssue.tsx')
  assert.match(bulk, /uidMissing = drafts\.filter\(d => clientUidMissing\(\{ type, items: d\.document_items, discount: discountOf\(d\), taxTreatment: d\.tax_treatment, client: d\.clients \}\)\)/)
  assert.match(bulk, /\{uidMissing\.length > 0 && \(\s*<p role="alert"[^>]*>\{t\('issueChecks\.clientUid', \{ clients: clientsOf\(uidMissing\) \}\)\}/)
  assert.match(read('lib/services/issue.ts'), /client_uid_missing: clientUidMissing\(\{ type: d\.type, items: d\.document_items \?\? \[\], discount: discountOf\(d\), taxTreatment: d\.tax_treatment, client: d\.clients \}\)/)
  assert.match(read('lib/mcp/actions/issue.ts'), /if \(d\.client_uid_missing\) out\.push\(notice\('mcp\.approve\.notices\.clientUid', /)
  // A company name does not make a client a business with a UID: an association or a small business may have none
  assert.deepEqual([makeT('de')('issueChecks.clientUid', { clients: 'Beispiel GmbH' }), makeT('de')('mcp.approve.notices.clientUid', { number: 'RE-2026-0043', client: 'Beispiel GmbH' })], [
    'Über 10.000 € Gesamtbetrag gehört die UID-Nummer des Kunden auf die Rechnung, falls er eine hat (§ 11 UStG). Zuerst beim Kunden ergänzen: Beispiel GmbH',
    'RE-2026-0043: Über 10.000 € Gesamtbetrag gehört die UID-Nr. des Kunden auf die Rechnung, falls er eine hat (§ 11 UStG). Zuerst beim Kunden ergänzen: Beispiel GmbH',
  ])
})

test('a line with 0 % beside Austrian VAT is pointed out while no text of the invoice says why, and nothing is refused', () => {
  const free = line(300, { vat_rate: 0, description: 'Leihgebühr Mikrofon' })
  for (const [name, over, pointedOut] of [
    ['a line with 20 % and one with 0 %', {}, true],
    ['only the one with 0 %', { items: [free] }, true],
    ['a client from before the tax treatment was kept', { taxTreatment: null }, true],
    ['notes about something else', { notes: 'Danke für den Auftrag!' }, true],
    ['every line with 20 %', { items: [line(100), line(200)] }, false],
    ['10 % and 13 % need no reason', { items: [line(100, { vat_rate: 10 }), line(200, { vat_rate: 13 })] }, false],
    ['0 % of nothing', { items: [line(100), line(0, { vat_rate: 0 })] }, false],
    ['a heading and a note have no rate', { items: [line(100), line(0, { line_type: 'section', vat_rate: 0 }), line(50, { line_type: 'note', vat_rate: 0 })] }, false],
    ['a deducted invoice brings its own', { items: [line(100), line(-50, { line_type: 'deduction', vat_rate: 0 })] }, false],
    ['the notes name the paragraph', { notes: 'Umsatzsteuerfrei nach § 6 Abs. 1 UStG' }, false],
    ['the line itself says it', { items: [line(100), { ...free, description: 'Leihgebühr Mikrofon, durchlaufender Posten' }] }, false],
    ['a note between the lines says it', { items: [line(100), free, line(0, { line_type: 'note', description: 'USt-frei: im Namen des Kunden bezahlt' })] }, false],
    ['in English', { notes: 'Microphone rental: disbursement paid on your behalf' }, false],
    ['an exemption in English', { notes: 'VAT exempt under Art. 132' }, false],
    ['reverse charge names itself', { taxTreatment: 'eu_reverse_charge' }, false],
    ['outside the EU', { taxTreatment: 'non_eu' }, false],
    ['a quote', { type: 'quote' }, false],
    ['a credit note', { type: 'credit_note' }, false],
  ] as const) assert.equal(zeroRateUnexplained({ type: 'invoice', items: [line(100), free], notes: null, taxTreatment: 'at_vat', ...over }), pointedOut, name)
  assert.deepEqual(issueProblems({
    type: 'invoice', currency: 'EUR', taxTreatment: 'at_vat', serviceDate: '2026-12-20', serviceDateEnd: null, isStorno: false, client: business, items: [free],
    settings: { company_name: 'Studio Muster', address_line1: 'Gasse 1', zip: '1010', city: 'Wien', uid_number: 'ATU12345678', iban: 'AT611904300234573201' },
  }), [])

  assert.match(read('components/forms/builder/IssueDialog.tsx'), /\{zeroRate && \(\s*<p role="alert"[^>]*>\{t\('issueChecks\.zeroRate'\)\}/)
  assert.match(read('components/forms/DocumentBuilder.tsx'), /zeroRate=\{zeroRateUnexplained\(\{ type, items: lines, notes, taxTreatment \}\)\}/)
  // The menu reads the texts the rule looks at: a reason that is not read would look like one that is missing
  const menu = read('components/layout/DocumentStatusBar.tsx')
  assert.match(menu, /\.select\('date, due_date, currency, tax_treatment, notes, [^']*document_items\(line_type, sort_order, description, /)
  assert.match(menu, /zeroRate: zeroRateUnexplained\(\{ type, items, notes: d\.notes, taxTreatment: d\.tax_treatment \}\),/)
  assert.match(menu, /zeroRate=\{!!issue\?\.zeroRate\}/)
  assert.match(read('lib/services/issue.ts'), /zero_rate_unexplained: zeroRateUnexplained\(\{ type: d\.type, items: d\.document_items \?\? \[\], notes: d\.notes, taxTreatment: d\.tax_treatment \}\)/)
  assert.match(read('lib/mcp/actions/issue.ts'), /if \(d\.zero_rate_unexplained\) out\.push\(notice\('mcp\.approve\.notices\.zeroRate', \{ number \}\)\)/)
  assert.equal(makeT('de')('issueChecks.zeroRate'), 'Eine Position hat 0 % USt. Der Grund gehört auf die Rechnung (§ 11 UStG), etwa „steuerfrei“ oder „durchlaufender Posten“ in die Anmerkungen.')
})

test('the reason for 0 % is found in the words an invoice has for it, not in words that only look like one', () => {
  // In the line's own text, and in the notes
  const asked = (text: string) => [[text, null], ['Drehgenehmigung MA 46', text]].map(([description, notes]) =>
    zeroRateUnexplained({ type: 'invoice', items: [line(100), line(300, { vat_rate: 0, description })], notes, taxTreatment: 'at_vat' }))
  for (const reason of [
    // The words the hint itself proposes
    'steuerfrei', 'durchlaufender Posten', 'exempt from VAT', 'disbursement',
    'Drehgenehmigung MA 46, im Namen und auf Rechnung des Kunden bezahlt', 'Hotel Graz, in Ihrem Namen gebucht', 'Durchlaufposten', 'USt.-frei', 'von der Umsatzsteuer befreit',
    'Kurs, § 6 Abs. 1 Z 11 UStG', 'Schadenersatz, nicht steuerbar', 'nicht umsatzsteuerpflichtig', 'Der Ersatz unterliegt nicht der Umsatzsteuer', 'keine USt, da Schadenersatz', 'MwSt. entfällt',
    'Übergang der Steuerschuld auf den Leistungsempfänger', 'Reverse Charge', 'innergemeinschaftliche Lieferung',
    'unecht befreit', 'Durchlaufposition', 'Preisgeld, nicht steuerbar', 'Danke für den Auftrag, es fällt keine USt an', 'Danke! Hotel Graz in Ihrem Namen gebucht',
    'exempt', '0% VAT: exempt', 'Thank you! Permit paid on your behalf',
    // Of the price or after a thank-you in the same sentence, but it says why
    'Preise ohne USt, da nicht steuerbar', 'Der Preis unterliegt nicht der Umsatzsteuer', 'Preise in EUR, keine USt da Leistungsort im Ausland', 'The price is not subject to VAT',
    'Danke für den Auftrag – Gebühr in Ihrem Namen bezahlt', 'Many thanks, paid on your behalf',
    'tax-free', 'exempt from Austrian VAT', 'not subject to VAT', 'not taxable in Austria', 'out of scope of VAT', 'VAT does not apply (damages)', 'Hotel, paid in the client’s name', 'paid on your behalf',
  ]) assert.deepEqual(asked(reason), [false, false], reason)
  for (const none of [
    // Costs passed on take the rate of the service, whatever the income tax law says of them
    'Kilometergeld lt. § 26 Z 4 EStG', 'Diäten gemäß § 26 EStG', 'Taxi, im eigenen Namen bezahlt',
    'Verzugszinsen gemäß § 456 UGB', 'Auftragsverarbeitung nach Art. 28 DSGVO', 'Rechnung gemäß § 11 Abs. 1 UStG', 'Alle Preise zzgl. USt.', 'Zahlbar ohne Abzug, USt-ID ATU12345678',
    // Nor what the prices include, or a thank-you
    'Preise ohne USt', 'Umsatzsteuer nicht im Preis enthalten', 'MwSt. nicht enthalten', 'Prices do not include VAT', 'VAT not included', 'Vielen Dank im Namen des gesamten Teams!', 'Thank you on behalf of the studio',
    'Alle Preise in EUR, ohne USt', 'Preise sind nicht inklusive Umsatzsteuer', 'Vielen Dank für Ihr Vertrauen, auch im Namen des Teams',
    'Artikel 5 der Kollektion', 'Kurzfilm namens „Aurora“', 'Fernsteuerbare Kamera', 'Durchlauf 2 der Korrektur', 'Befreiung der Räume', 'Work outside the scope of the original brief', 'Client has no VAT number',
  ]) assert.deepEqual(asked(none), [true, true], none)
})
