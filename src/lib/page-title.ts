import type { Metadata } from 'next'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/auth'
import type { DictKey } from '@/lib/i18n'
import { getT } from '@/lib/i18n/server'
import { createClient } from '@/lib/supabase/server'
import { clientDisplayName, type NamedClient } from '@/lib/utils/clients'
import type { DocumentType } from '@/types'

// What the browser calls a page in its tabs and its history: each page.tsx exports one of these as its
// generateMetadata. The app's layout adds „· Mado Invoice“, and says that alone where a page has no title.
export const pageTitle = (key: DictKey) => async (): Promise<Metadata> => ({ title: (await getT()).t(key) })

// A detail page is called by its row. One small read of its own and not the page's: Next asks for the title of every
// link on the screen in advance. Unlike the page's reads it never throws: without an answer the title is left out, and
// the page says what is wrong.
const rowTitle = (read: (supabase: SupabaseClient, id: string) => Promise<string | null | undefined>) =>
  async ({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> => {
    const { id } = await params
    const title = isUuid(id) ? await read(await createClient(), id) : null
    return title ? { title } : {}
  }

// The number; a draft has none, so its client tells it from the other drafts.
export const documentTitle = (type: DocumentType) => rowTitle(async (supabase, id) => {
  const { data } = await supabase.from('documents').select('number, clients(name, company)').eq('id', id).eq('type', type).maybeSingle()
  if (!data || data.number) return data?.number
  return [(await getT()).t('common.draft'), clientDisplayName(data.clients as unknown as NamedClient | null)].filter(Boolean).join(' · ')
})

export const clientTitle = rowTitle(async (supabase, id) =>
  clientDisplayName((await supabase.from('clients').select('name, company').eq('id', id).maybeSingle()).data))

export const projectTitle = rowTitle(async (supabase, id) =>
  (await supabase.from('projects').select('name').eq('id', id).maybeSingle()).data?.name)
