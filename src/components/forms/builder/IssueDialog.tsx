'use client'

import { useId, useState } from 'react'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { formatDate, today } from '@/lib/utils/document'
import { dueBeforeDate, dueOver } from '@/lib/utils/issue-checks'
import { useT } from '@/lib/i18n/client'
import type { DocumentType, IssueProblem } from '@/types'
import { IssueProblemList } from './IssueProblems'

export interface IssueDialogProps {
  open: boolean
  type: DocumentType
  title?: React.ReactNode
  description?: React.ReactNode
  confirmLabel?: React.ReactNode
  busy?: boolean
  // The draft's date when it lies before today: issuing offers today's date instead.
  staleDate: string | null
  // The date the document carries when it keeps its own.
  draftDate: string
  // … and its due date (a quote's "valid until").
  draftDue: string | null
  // Paid, accepted or rejected in the same step: no due date is waited for.
  closed?: boolean
  // Invoices: the due date that follows from today's date.
  todayDue: string | null
  latestIssued: { number: string; date: string } | null
  numberFor: (isoDate: string) => string
  // The formatted total when it is zero: issuing it is asked about, not refused.
  zeroTotal: string | null
  // The client whose UID the invoice should show and Mado does not have.
  uidMissing: string | null
  // A line with 0 % VAT whose reason the invoice does not give.
  zeroRate: boolean
  // What the server refused (422), shown until the dialog is closed.
  problems?: IssueProblem[] | null
  onConfirm: (useToday: boolean) => void
  onCancel: () => void
  // What the opener adds; as a function it is told the date the document gets.
  children?: React.ReactNode | ((issueDate: string) => React.ReactNode)
}

// The one confirmation before a number is taken, for the editor and the status menu alike.
export function IssueDialog({
  open, type, title, description, confirmLabel, busy, staleDate, draftDate, draftDue, closed, todayDue, latestIssued,
  numberFor, zeroTotal, uidMissing, zeroRate, problems, onConfirm, onCancel, children,
}: IssueDialogProps) {
  const { t, lang } = useT()
  const uid = useId()
  const [useToday, setUseToday] = useState(true)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setUseToday(true)
  }
  const redated = !!staleDate && useToday
  const issueDate = redated ? today() : draftDate
  // Today's date brings a due date of its own.
  const earlyDue = !redated && dueBeforeDate(type, draftDate, draftDue) ? draftDue : null
  const pastDue = !redated && !closed && dueOver(type, draftDate, draftDue, today()) ? draftDue : null
  const number = numberFor(issueDate)

  return (
    <ConfirmDialog
      open={open}
      title={title ?? t(`builder.issueTitle.${type}`)}
      description={description ?? t('builder.issueDesc', { number: t(`docTypeNumber.${type}`) })}
      confirmLabel={confirmLabel ?? t('builder.issueAndContinue')}
      busy={busy}
      onConfirm={() => onConfirm(useToday)}
      onCancel={onCancel}
    >
      <div className="space-y-3 text-sm">
        {staleDate && (
          <fieldset className="space-y-2">
            <legend className="text-neutral-700 dark:text-neutral-300 mb-2">{t('issueChecks.staleDate', { date: formatDate(staleDate, lang) })}</legend>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input type="radio" name={`${uid}-issue-date`} checked={useToday} onChange={() => setUseToday(true)} className="w-4 h-4 accent-neutral-900 dark:accent-white" />
              {todayDue
                ? t('issueChecks.useTodayDue', { date: formatDate(today(), lang), due: formatDate(todayDue, lang) })
                : t('issueChecks.useToday', { date: formatDate(today(), lang) })}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input type="radio" name={`${uid}-issue-date`} checked={!useToday} onChange={() => setUseToday(false)} className="w-4 h-4 accent-neutral-900 dark:accent-white" />
              {t('issueChecks.keepDate', { date: formatDate(staleDate, lang) })}
            </label>
          </fieldset>
        )}
        {latestIssued && issueDate < latestIssued.date && (
          <p role="alert" className="text-amber-700 dark:text-amber-300">
            {t('issueChecks.earlierThanLatest', { number: latestIssued.number, date: formatDate(latestIssued.date, lang) })}
          </p>
        )}
        {earlyDue && (
          <p role="alert" className="text-amber-700 dark:text-amber-300">
            {t(type === 'quote' ? 'issueChecks.validBeforeDate' : 'issueChecks.dueBeforeDate', { due: formatDate(earlyDue, lang) })}
          </p>
        )}
        {pastDue && (
          <p role="alert" className="text-amber-700 dark:text-amber-300">
            {t(type === 'quote' ? 'issueChecks.validOver' : 'issueChecks.dueOver', { due: formatDate(pastDue, lang) })}
          </p>
        )}
        {uidMissing && (
          <p role="alert" className="text-amber-700 dark:text-amber-300">{t('issueChecks.clientUid', { clients: uidMissing })}</p>
        )}
        {zeroRate && (
          <p role="alert" className="text-amber-700 dark:text-amber-300">{t('issueChecks.zeroRate')}</p>
        )}
        {zeroTotal && (
          <p role="alert" className="text-amber-700 dark:text-amber-300">{t('editor.zeroTotal', { amount: zeroTotal })}</p>
        )}
        {number && (
          <p className="text-neutral-500 dark:text-neutral-400">{t('issueChecks.expectedNumber', { number })}</p>
        )}
        {typeof children === 'function' ? children(issueDate) : children}
        {!!problems?.length && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 dark:bg-red-950/30 dark:border-red-900 px-3 py-2 text-red-800 dark:text-red-300">
            <p className="font-medium">{t('issueChecks.title')}</p>
            <IssueProblemList problems={problems} />
          </div>
        )}
      </div>
    </ConfirmDialog>
  )
}
