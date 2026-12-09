// A booking Bookamat refuses for its country names the country it was sent with (the owner's
// decision of 8 Dec 2026: Mado no longer changes or drops it); any other refusal keeps Bookamat's
// own words. Bookamat's wording of that refusal is not documented: the text here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countryRefusal } from '@/lib/bookamat'

const SAID = 'Land passt nicht zu den Steuerkonten.'

test('a refused country is named, with Bookamat’s words after it', () => {
  assert.equal(countryRefusal({ country: ' DE ' }, { country: [SAID] }, SAID),
    `Land „DE“ nimmt Bookamat nicht an — Land oder Vorsteuer- bzw. Umsatzsteuerkonto prüfen (Bookamat: ${SAID})`)
})

test('no country sent, or Bookamat names no country field: its own words stay', () => {
  // An income booking sends no country
  assert.equal(countryRefusal({ title: 'RN-209906001 – Muster Client' }, { country: [SAID] }, SAID), null)
  assert.equal(countryRefusal({ country: '' }, { country: [SAID] }, SAID), null)
  assert.equal(countryRefusal({ country: 'DE' }, { non_field_errors: [SAID] }, SAID), null)
  assert.equal(countryRefusal({ country: 'DE' }, [SAID], SAID), null)
  assert.equal(countryRefusal({ country: 'DE' }, 'Bad Request', 'Bad Request'), null)
  assert.equal(countryRefusal(undefined, { country: [SAID] }, SAID), null)
})
