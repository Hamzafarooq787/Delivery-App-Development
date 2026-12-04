"use server"

import { createAdminClient } from "@/lib/supabase/admin"
import { checkRequestRateLimit } from "@/lib/request-rate-limit"
import { contactFormSchema } from "@/lib/contact-form"
import { boundedFetch } from "@/lib/short-request"

export async function submitContactForm(data: unknown): Promise<{ error?: string }> {
  const parsed = contactFormSchema.safeParse(data)
  if (!parsed.success) return { error: "Enter all fields, a valid email address and a message of up to 5,000 characters." }
  const rateError = await checkRequestRateLimit("contact")
  if (rateError) return { error: rateError }
  const { firstName, lastName, email, subject, message } = parsed.data
  try {
    const { error } = await createAdminClient(boundedFetch(5000)).from("contact_requests").insert({
      first_name: firstName, last_name: lastName, email, subject, message,
    })
    if (error) return { error: "Failed to send your message. Please try again later." }
    return {}
  } catch {
    return { error: "Failed to send your message. Please try again later." }
  }
}
