import { Activity, BookOpen, Calendar, ChartNoAxesCombined, Gauge, LayoutDashboard, Mail, MessageCircle, Newspaper, Package, RefreshCw, Rss } from 'lucide-react'

const icons = new Map([
  ['activity', Activity], ['book-open', BookOpen], ['calendar', Calendar], ['chart', ChartNoAxesCombined], ['gauge', Gauge],
  ['layout-dashboard', LayoutDashboard], ['mail', Mail], ['message-circle', MessageCircle], ['newspaper', Newspaper], ['package', Package],
  ['refresh-cw', RefreshCw], ['rss', Rss]
])

export function SidecarIcon({ name }: { name?: string }) {
  if (!name) return null
  const Icon = icons.get(name)
  if (!Icon && /\p{Extended_Pictographic}/u.test(name)) {
    return <span aria-hidden="true" data-sidecar-icon={name} className="shrink-0">{name}</span>
  }
  const Glyph = Icon ?? Package
  return <span aria-hidden="true" data-sidecar-icon={name} className="inline-flex shrink-0 items-center [&_svg]:size-3.5"><Glyph /></span>
}
