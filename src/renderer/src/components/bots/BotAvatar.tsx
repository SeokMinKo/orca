import first from '@/assets/bot-mascot-cutouts/A1-cut.webp'
import second from '@/assets/bot-mascot-cutouts/E1-cut.webp'
import { cn } from '@/lib/class-names'

export function BotAvatar({ slug, className }: { slug: string; className?: string }) {
  const sum = [...slug].reduce((total, char) => total + char.charCodeAt(0), 0)
  return (
    <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md bg-worktree-sidebar-foreground/8', className)}>
      <img src={sum % 2 ? first : second} alt="" className="size-[85%] object-contain" />
    </span>
  )
}
