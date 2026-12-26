import { useMemo, useState } from 'react'

const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'"

// Parse in an inert template. No remote document, same-origin privileges, scripts or navigation.
export function staticDocument(source: string) {
  if (typeof document === 'undefined') return ''
  const template = document.createElement('template')
  template.innerHTML = source
  const root = template.content
  for (const node of root.querySelectorAll('script,meta,link,base,frame,iframe,object,embed,template,noscript,portal,applet,animate,animateMotion,animateTransform,set,foreignObject')) node.remove()
  for (const node of root.querySelectorAll('*')) {
    for (const attr of Array.from(node.attributes)) {
      if (/^(?:on.*|href|action|formaction|target|ping|srcdoc|srcset|autofocus|autoplay|background|poster|download|nonce)$/i.test(attr.localName)
        || (attr.localName === 'src' && !(node.localName === 'img' && /^data:image\//i.test(attr.value)))) node.removeAttributeNode(attr)
    }
  }
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy
    + '"><meta name="referrer" content="no-referrer"><style>img{max-width:100%}</style>' + template.innerHTML
}

export function HtmlPreview({ source }: { source: string }) {
  const html = useMemo(() => staticDocument(source), [source])
  return <iframe title="HTML 预览" sandbox="" referrerPolicy="no-referrer" srcDoc={html}
    style={{ display: 'block', width: '100%', height: '60vh', background: 'white', border: 0, borderRadius: 6 }} />
}

export function HtmlSnippet({ source }: { source: string }) {
  const [open, setOpen] = useState(false)
  return <div>
    <button type="button" className="dt-mode-tab" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? '查看源码' : '预览 HTML'}
    </button>
    {open ? <HtmlPreview source={source} /> : <pre className="dt-md-pre"><code>{source}</code></pre>}
  </div>
}
