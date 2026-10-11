import { useEffect } from 'react'
import { animate, motion, useMotionValue, useTransform } from 'motion/react'

export function AnimatedNumber({ value, format }: { value: number; format?: (n: number) => string }) {
  const mv = useMotionValue(value)
  const text = useTransform(mv, (v) => (format ? format(v) : String(Math.round(v))))

  useEffect(() => {
    const controls = animate(mv, value, { duration: 0.5, ease: [0.2, 0, 0, 1] })
    return () => controls.stop()
  }, [value, mv])

  return <motion.span className="tabular-nums">{text}</motion.span>
}
