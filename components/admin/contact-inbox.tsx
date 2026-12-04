import { getAdminActor } from '@/lib/admin-access'
import { createAdminClient } from '@/lib/supabase/admin'
import { boundedFetch } from '@/lib/short-request'

export async function ContactInbox() {
  if (!await getAdminActor('support')) return null
  const { data, error } = await createAdminClient(boundedFetch(5000)).from('contact_requests')
    .select('id,first_name,last_name,email,subject,message,created_at')
    .order('created_at', { ascending: false }).limit(100)
  return <section className="mx-5 mb-12" aria-labelledby="contact-inbox-heading">
    <h2 id="contact-inbox-heading" className="text-2xl font-bold mb-2">Website contact inbox</h2>
    <p className="text-sm text-[var(--color-on-surface-variant)] mb-5">Latest 100 enquiries from the public contact form. Reply using the sender’s email address.</p>
    {error ? <p role="alert">Contact messages could not load. Refresh to try again.</p> :
      !data?.length ? <p>No website enquiries yet.</p> :
      <div className="space-y-3">{data.map(row => <details key={row.id} className="rounded-xl border border-[var(--color-outline-variant)]/20 p-4">
        <summary className="cursor-pointer break-words">{row.subject} · {row.first_name} {row.last_name} · {new Date(row.created_at).toLocaleString('en-GB', { timeZone: 'Europe/London' })}</summary>
        <p className="whitespace-pre-wrap break-words my-4">{row.message}</p>
        <a className="underline break-all" href={`mailto:${encodeURIComponent(row.email)}?subject=${encodeURIComponent(`Re: ${row.subject}`)}`}>Reply to {row.email}</a>
      </details>)}</div>}
  </section>
}
