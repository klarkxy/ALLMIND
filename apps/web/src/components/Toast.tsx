import { useMemo, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Toaster } from '@/components/ui/sonner'

interface ToastApi {
  notify: (text: string) => void
  notifyError: (text: string) => void
}

export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <Toaster position="bottom-right" richColors={false} closeButton />
    </>
  )
}

export function useToast(): ToastApi {
  return useMemo<ToastApi>(
    () => ({
      notify: (text) => toast(text),
      notifyError: (text) => toast.error(text),
    }),
    [],
  )
}
