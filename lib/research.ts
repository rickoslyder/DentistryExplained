import { z } from 'zod'
import { safeFetch } from '@/lib/primitives/http-safe'

const RESEARCH_SERVICE_URL = process.env.RESEARCH_SERVICE_URL || 'http://localhost:8000'

function getResearchAuthToken(override?: string): string {
  const token = override ?? process.env.RESEARCH_SERVICE_AUTH_TOKEN
  if (!token) {
    throw new Error('RESEARCH_SERVICE_AUTH_TOKEN is not configured')
  }
  return token
}

function getAllowedResearchHosts(baseUrl: string): string[] {
  try {
    return [new URL(baseUrl).hostname]
  } catch {
    return []
  }
}

export const ResearchRequestSchema = z.object({
  topic: z.string().min(1).max(500),
  reportType: z.enum(['research_report', 'outline_report', 'detailed_report']).default('research_report'),
  sourcesCount: z.number().int().min(5).max(20).default(10),
  focusMedical: z.boolean().default(true),
  includeCitations: z.boolean().default(true),
  audience: z.enum(['general', 'professional']).default('general'),
  readingLevel: z.enum(['basic', 'intermediate', 'advanced']).default('intermediate'),
})

export const ResearchResponseSchema = z.object({
  topic: z.string(),
  report: z.string(),
  sources: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
    })
  ),
  metadata: z.object({
    report_type: z.string(),
    sources_count: z.number(),
    medical_focus: z.boolean(),
    word_count: z.number(),
    audience: z.string().optional(),
    reading_level: z.string().optional(),
  }),
  generated_at: z.string(),
})

export type ResearchRequest = z.infer<typeof ResearchRequestSchema>
export type ResearchResponse = z.infer<typeof ResearchResponseSchema>

export class ResearchService {
  private baseUrl: string
  private authTokenOverride?: string

  constructor(baseUrl?: string, authToken?: string) {
    this.baseUrl = (baseUrl || RESEARCH_SERVICE_URL).replace(/\/+$/, '')
    this.authTokenOverride = authToken
  }

  async conductResearch(request: ResearchRequest, signal?: AbortSignal): Promise<ResearchResponse> {
    const authToken = getResearchAuthToken(this.authTokenOverride)
    const response = await safeFetch(`${this.baseUrl}/research`, {
      method: 'POST',
      allowHttp: true,
      allowConfiguredPrivateHost: true,
      allowedHosts: getAllowedResearchHosts(this.baseUrl),
      timeoutMs: 60_000,
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        topic: request.topic,
        report_type: request.reportType,
        sources_count: request.sourcesCount,
        focus_medical: request.focusMedical,
        include_citations: request.includeCitations,
        audience: request.audience,
        reading_level: request.readingLevel,
      }),
    })

    if (!response.ok) {
      throw new Error(`Research service error: ${response.status}`)
    }

    const data = await response.json()
    return ResearchResponseSchema.parse(data)
  }

  async professionalResearch(request: ResearchRequest, signal?: AbortSignal): Promise<ResearchResponse> {
    const authToken = getResearchAuthToken(this.authTokenOverride)
    const response = await safeFetch(`${this.baseUrl}/research/professional`, {
      method: 'POST',
      allowHttp: true,
      allowConfiguredPrivateHost: true,
      allowedHosts: getAllowedResearchHosts(this.baseUrl),
      timeoutMs: 60_000,
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        topic: request.topic,
        report_type: request.reportType,
        sources_count: request.sourcesCount,
        focus_medical: true,
        include_citations: request.includeCitations,
        audience: 'professional',
        reading_level: request.readingLevel || 'intermediate',
      }),
    })

    if (!response.ok) {
      throw new Error(`Research service error: ${response.status}`)
    }

    const data = await response.json()
    return ResearchResponseSchema.parse(data)
  }

  async checkHealth(signal?: AbortSignal): Promise<boolean> {
    try {
      const response = await safeFetch(`${this.baseUrl}/health`, {
        allowHttp: true,
        allowConfiguredPrivateHost: true,
        allowedHosts: getAllowedResearchHosts(this.baseUrl),
        timeoutMs: 5_000,
        signal,
      })
      return response.ok
    } catch {
      return false
    }
  }
}

export function formatResearchAsMarkdown(research: ResearchResponse): string {
  const audience = research.metadata.audience || 'general'
  const readingLevel = research.metadata.reading_level || 'intermediate'
  const safeTopic = research.topic.replace(/"/g, '\\"')

  const header = `---
title: "Draft: ${safeTopic}"
excerpt: "An AI-generated research report on ${safeTopic}."
category: "dental-problems"
tags: ["AI-generated", "draft", "research", "${audience}", "${readingLevel}"]
status: "draft"
featured: false
reviewed: false
audience: "${audience}"
readingLevel: "${readingLevel}"
generatedAt: "${research.generated_at}"
---

`

  const content = research.report

  const sourcesSection = `

## Sources

${research.sources
  .map((source, index) => `${index + 1}. [${source.title}](${source.url})\n   ${source.snippet}`)
  .join('\n\n')}

---

**Note:** This is an AI-generated draft based on web research. It requires professional medical review before publication.
**Generated:** ${new Date(research.generated_at).toLocaleString()}
**Word Count:** ${research.metadata.word_count}
`

  return header + content + sourcesSection
}
