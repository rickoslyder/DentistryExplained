/**
 * Single-owner hardened base MDX components (stateless, SSR & client safe).
 * Consumed by lib/mdx.tsx, lib/mdx-components-registry.tsx, components/mdx-content.tsx,
 * and components/admin/mdx-editor-advanced-v2.tsx so there are zero unhardened
 * duplicate <a>, <img>, <iframe>, or <VideoEmbed> definitions.
 */

import React from 'react'
import Link from 'next/link'
import Image from 'next/image'
import {
  validateSafeEmbedUrl,
  validateSafeImageUrl,
  validateSafeLinkUrl,
} from '@/lib/primitives/sanitize'

function stripDangerousProps(props: Record<string, any>): Record<string, any> {
  const clean: Record<string, any> = {}
  for (const [k, v] of Object.entries(props)) {
    const lower = k.toLowerCase()
    if (
      lower.startsWith('on') ||
      lower === 'dangerouslysetinnerhtml' ||
      lower === 'srcdoc' ||
      lower === 'formaction' ||
      lower === 'style'
    ) {
      continue
    }
    clean[k] = v
  }
  return clean
}

export function SafeAnchor({ href, children, ...rest }: any) {
  const safeHref = validateSafeLinkUrl(href)
  if (!safeHref) {
    return <span className="text-muted-foreground">{children}</span>
  }
  const safeProps = stripDangerousProps(rest)
  const isInternal = safeHref.startsWith('/') || safeHref.startsWith('#')
  if (isInternal) {
    return (
      <Link
        href={safeHref}
        className={safeProps.className || 'text-primary underline-offset-4 hover:underline'}
        {...safeProps}
      >
        {children}
      </Link>
    )
  }
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className={safeProps.className || 'text-primary underline-offset-4 hover:underline'}
      {...safeProps}
    >
      {children}
    </a>
  )
}

export function SafeImage({ src, alt, ...rest }: any) {
  const safeSrc = validateSafeImageUrl(src)
  if (!safeSrc) {
    return null
  }
  const safeProps = stripDangerousProps(rest)
  return (
    <div className="my-4">
      <Image
        src={safeSrc}
        alt={typeof alt === 'string' ? alt : ''}
        width={Number(safeProps.width) || 800}
        height={Number(safeProps.height) || 400}
        className={safeProps.className || 'rounded-lg w-full h-auto'}
        {...safeProps}
      />
    </div>
  )
}

export function SafeNextLink({ href, children, ...rest }: any) {
  return (
    <SafeAnchor href={href} {...rest}>
      {children}
    </SafeAnchor>
  )
}

export function SafeNextImage({ src, alt, ...rest }: any) {
  const safeSrc = validateSafeImageUrl(src)
  if (!safeSrc) {
    return null
  }
  const safeProps = stripDangerousProps(rest)
  return (
    <Image
      src={safeSrc}
      alt={typeof alt === 'string' ? alt : ''}
      width={Number(safeProps.width) || 800}
      height={Number(safeProps.height) || 400}
      {...safeProps}
    />
  )
}

export function SafeVideoEmbed({ url, title }: { url?: string; title?: string }) {
  const safeEmbedUrl = validateSafeEmbedUrl(url)
  if (!safeEmbedUrl) {
    return null
  }
  return (
    <div className="video-embed mb-6">
      <div className="relative pb-[56.25%] h-0">
        <iframe
          src={safeEmbedUrl}
          title={typeof title === 'string' && title.trim() ? title : 'Video'}
          frameBorder="0"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
          sandbox="allow-scripts allow-same-origin allow-presentation"
          referrerPolicy="strict-origin-when-cross-origin"
          className="absolute top-0 left-0 w-full h-full rounded-lg"
        />
      </div>
      {title && <p className="text-sm text-gray-600 mt-2 text-center">{title}</p>}
    </div>
  )
}

export function SafeIframe({ src, title, className }: any) {
  const safeEmbedUrl = validateSafeEmbedUrl(src)
  if (!safeEmbedUrl) {
    return null
  }
  return (
    <iframe
      src={safeEmbedUrl}
      title={typeof title === 'string' && title.trim() ? title : 'Embedded content'}
      frameBorder="0"
      sandbox="allow-scripts allow-same-origin allow-presentation"
      referrerPolicy="strict-origin-when-cross-origin"
      className={typeof className === 'string' ? className : 'w-full rounded-lg'}
    />
  )
}

export const safeBaseMdxComponents = {
  a: SafeAnchor,
  img: SafeImage,
  iframe: SafeIframe,
  Link: SafeNextLink,
  Image: SafeNextImage,
  VideoEmbed: SafeVideoEmbed,
}
