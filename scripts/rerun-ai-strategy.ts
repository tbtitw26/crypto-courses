// scripts/rerun-ai-strategy.ts - Re-run one AI strategy order locally, without Inngest.
// Mirrors the generate-ai-strategy Inngest function: LLM -> PDF -> Supabase -> ready -> "PDF ready" email.
//
// Usage: npx tsx scripts/rerun-ai-strategy.ts <jobId> [envFile=.env]

import { config as loadEnv } from 'dotenv'
import { resolve } from 'path'

const [jobIdArg, envFile = '.env'] = process.argv.slice(2)
loadEnv({ path: resolve(process.cwd(), envFile), override: true })

const RERUNNABLE = ['in_queue', 'delayed', 'failed']

function clampCourse(course: any) {
  if (course.modules?.length > 2) course.modules = course.modules.slice(0, 2)
  course.modules?.forEach((module: any) => {
    if (module.lessons?.length > 2) module.lessons = module.lessons.slice(0, 2)
    module.lessons?.forEach((lesson: any) => {
      if (lesson.content_blocks?.length > 1) lesson.content_blocks = lesson.content_blocks.slice(0, 1)
    })
    if (module.checklist?.items?.length > 3) module.checklist.items = module.checklist.items.slice(0, 3)
    if (module.exercise?.steps?.length > 2) module.exercise.steps = module.exercise.steps.slice(0, 2)
    if (module.risk_box?.points?.length > 2) module.risk_box.points = module.risk_box.points.slice(0, 2)
    if (module.module_summary?.key_takeaways?.length > 2) {
      module.module_summary.key_takeaways = module.module_summary.key_takeaways.slice(0, 2)
    }
  })
  if (course.diagrams) course.diagrams = []
  if (course.glossary?.length > 3) course.glossary = course.glossary.slice(0, 3)
  if (course.quiz?.questions?.length > 2) course.quiz.questions = course.quiz.questions.slice(0, 2)
  if (course.one_page_summary?.sections?.length > 3) {
    course.one_page_summary.sections = course.one_page_summary.sections.slice(0, 3)
    course.one_page_summary.sections.forEach((section: any) => {
      if (section.bullets?.length > 4) section.bullets = section.bullets.slice(0, 4)
    })
  }
  const p = course.preface
  if (p) {
    if (p.who_this_is_for?.length > 3) p.who_this_is_for = p.who_this_is_for.slice(0, 3)
    if (p.what_you_will_learn?.length > 4) p.what_you_will_learn = p.what_you_will_learn.slice(0, 4)
    if (p.what_this_course_will_not_do?.length > 3) p.what_this_course_will_not_do = p.what_this_course_will_not_do.slice(0, 3)
    if (p.prerequisites?.length > 2) p.prerequisites = p.prerequisites.slice(0, 2)
  }
  return course
}

async function main() {
  const jobId = Number(jobIdArg)
  if (!Number.isInteger(jobId)) throw new Error('Usage: npx tsx scripts/rerun-ai-strategy.ts <jobId> [envFile]')

  // Imported after the env file is loaded: these modules read process.env at import time
  const { prisma } = await import('../lib/prisma')
  const { generateAIStrategy } = await import('../lib/openai/generate')
  const { generateCoursePdf } = await import('../lib/pdf/pdf-generator')
  const { uploadPrivateAsset, encodeSupabasePath } = await import('../lib/supabase/storage')
  const { sendPdfReadyEmail } = await import('../lib/email')

  const job = await prisma.aiStrategyRun.findUnique({ where: { id: jobId }, include: { user: true } })
  if (!job) throw new Error(`Job ${jobId} not found`)
  if (!RERUNNABLE.includes(job.status)) throw new Error(`Job ${jobId} is "${job.status}", expected one of ${RERUNNABLE.join(', ')}`)

  const lang = job.language === 'ar' ? 'ar' : 'en'
  const payload = (job.request_payload ?? {}) as Record<string, string | undefined>
  const update = (data: Record<string, unknown>) => prisma.aiStrategyRun.update({ where: { id: jobId }, data })

  try {
    await update({ status: 'processing', status_stage: 'generating', status_progress: 5, status_message: 'Generating content via LLM...', status_error: null })
    console.log(`[${jobId}] LLM generation...`)
    const result = await generateAIStrategy({
      experienceYears: job.experience_years,
      depositBudget: job.deposit_budget,
      riskTolerance: job.risk_tolerance,
      markets: job.markets,
      tradingStyle: job.trading_style,
      timeCommitment: job.time_commitment ?? undefined,
      mainObjective: job.main_objective,
      market: payload.market ?? undefined,
      timeframe: payload.timeframe ?? undefined,
      riskPerTrade: payload.riskPerTrade ?? undefined,
      maxTrades: payload.maxTrades ?? undefined,
      instruments: payload.instruments ?? undefined,
      focus: payload.focus ?? undefined,
      detailLevel: payload.detailLevel ?? undefined,
      language: lang,
    })
    const course = clampCourse(result.course)
    const courseId = course.meta.course_id
    await update({
      ai_response_structured: course as any,
      rendered_text: JSON.stringify(course),
      prompt_tokens: result.tokens.prompt,
      completion_tokens: result.tokens.completion,
      total_tokens: result.tokens.total,
      ai_model: result.model,
      status_stage: 'rendering',
      status_progress: 40,
      status_message: 'Rendering PDF...',
    })

    console.log(`[${jobId}] Rendering PDF...`)
    const pdf = await generateCoursePdf(course, '', {}, courseId, lang === 'ar' ? 'AR' : 'EN', 'ai-strategy')
    const bucket = process.env.SUPABASE_BUCKET_COURSE_PDF ?? process.env.SUPABASE_PDF_BUCKET ?? 'course-pdf'
    const key = `ai-strategy/${courseId}-${lang}-${jobId}.pdf`
    await uploadPrivateAsset(bucket, key, pdf.buffer, { contentType: 'application/pdf', upsert: true })
    const pdfUrl = encodeSupabasePath(bucket, key)
    console.log(`[${jobId}] Uploaded ${pdfUrl} (${pdf.buffer.length} bytes)`)

    const ready = await prisma.aiStrategyRun.updateMany({
      where: { id: jobId, status: { notIn: ['cancelled', 'refunded'] } },
      data: { status: 'ready', status_stage: 'done', status_progress: 100, status_message: 'Generation completed successfully', pdf_url: pdfUrl, status_error: null },
    })
    if (ready.count === 0) throw new Error('Order was cancelled or refunded meanwhile; not marking ready')

    const userName = `${job.user.first_name} ${job.user.last_name || ''}`.trim() || 'User'
    const title = job.main_objective.substring(0, 50) + (job.main_objective.length > 50 ? '...' : '')
    const email = await sendPdfReadyEmail({ userEmail: job.user.email, userName, jobId, type: 'ai-strategy', title, locale: lang })
    await update({
      email_status: email.error ? 'failed' : 'sent',
      email_sent_at: email.error ? null : new Date(),
      email_error: email.error || null,
      email_message_id: email.messageId || null,
    })
    console.log(`[${jobId}] Ready. Email: ${email.error ? `FAILED (${email.error})` : `sent (${email.messageId})`}`)
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    await update({ status: 'failed', status_stage: 'failed', status_error: message, status_message: `Generation failed: ${message}` })
    throw error
  } finally {
    await prisma.$disconnect()
  }
}

main().catch((error) => {
  console.error('Error:', error instanceof Error ? error.message : error)
  process.exit(1)
})
