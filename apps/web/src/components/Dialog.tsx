import type { ReactNode } from 'react'
import {
  Dialog as DialogRoot,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

interface DialogProps {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  footer?: ReactNode
  /** 提交中等场景禁止关闭 */
  busy?: boolean
  /** 更宽的表单弹窗 */
  wide?: boolean
}

/** Radix/shadcn 弹窗：Esc、点击遮罩关闭（busy 时禁止），焦点圈定。 */
export function Dialog({ open, onClose, title, children, footer, busy = false, wide = false }: DialogProps) {
  return (
    <DialogRoot open={open} onOpenChange={(next) => { if (!next && !busy) onClose() }}>
      <DialogContent
        showCloseButton={false}
        className={wide ? 'sm:max-w-[640px] max-h-[85vh] overflow-y-auto' : 'sm:max-w-md max-h-[85vh] overflow-y-auto'}
        onEscapeKeyDown={(event) => { if (busy) event.preventDefault() }}
        onPointerDownOutside={(event) => { if (busy) event.preventDefault() }}
        onInteractOutside={(event) => { if (busy) event.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{title}</DialogDescription>
        </DialogHeader>
        <div>{children}</div>
        {footer ? <div className="mt-3.5 flex justify-end gap-2">{footer}</div> : null}
      </DialogContent>
    </DialogRoot>
  )
}
