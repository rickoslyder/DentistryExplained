import Script from 'next/script'

const GTM_ID_RE = /^GTM-[A-Z0-9]{4,16}$/
const GA4_ID_RE = /^G-[A-Z0-9]{6,16}$/

const RAW_GTM_ID = process.env.NEXT_PUBLIC_GTM_ID || 'GTM-MVDNCWGV'
const RAW_GA4_ID = process.env.NEXT_PUBLIC_GA4_ID || 'G-PC5CJTZ95B'

const GTM_ID = GTM_ID_RE.test(RAW_GTM_ID) ? RAW_GTM_ID : null
const GA4_ID = GA4_ID_RE.test(RAW_GA4_ID) ? RAW_GA4_ID : null

export function GoogleTagManager() {
  if (!GTM_ID) return null
  return (
    <Script id="gtm-script" strategy="afterInteractive">
      {`(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s);j.async=true;j.src="https://xtnpqrnt.eue.stape.net/8m4gzxtnpqrnt.js?"+i;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','bqeb4=aWQ9R1RNLU1WRE5DV0dW&sort=asc');`}
    </Script>
  )
}

export function GoogleAnalytics() {
  if (!GA4_ID) return null
  return (
    <>
      <Script
        src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(GA4_ID)}`}
        strategy="afterInteractive"
      />
      <Script id="ga4-script" strategy="afterInteractive">
        {`window.dataLayer = window.dataLayer || []; function gtag(){dataLayer.push(arguments);} gtag('js', new Date()); gtag('config', ${JSON.stringify(GA4_ID)});`}
      </Script>
    </>
  )
}

export function GoogleTagManagerNoscript() {
  if (!GTM_ID) return null
  return (
    <noscript>
      <iframe
        src={`https://xtnpqrnt.eue.stape.net/ns.html?id=${encodeURIComponent(GTM_ID)}`}
        height="0"
        width="0"
        style={{ display: 'none', visibility: 'hidden' }}
      />
    </noscript>
  )
}
