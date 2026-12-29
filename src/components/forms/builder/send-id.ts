// An email tried again unchanged keeps its id, so that one whose answer got lost is not sent twice
// (/api/gmail/send). Not kept in the editor: that of a new document gives way to the one of its own
// page once the email dialog is closed.
import { makeId } from './model'

const tried: Record<string, Record<string, string>> = {}

export function sendIdOf(mail: { documentId: string }): string {
  return ((tried[mail.documentId] ??= {})[JSON.stringify(mail)] ??= makeId())
}

// One of the document's emails is known to be out: the same one again is meant to go out again.
export function forgetSendIds(documentId: string) {
  delete tried[documentId]
}
