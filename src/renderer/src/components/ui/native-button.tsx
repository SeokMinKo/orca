import type { ComponentProps } from 'react'
import type { VariantProps } from 'class-variance-authority'
import { buttonVariants } from './button-variants'

export function NativeButton({
  variant = 'default', size = 'default', className, ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return <button data-slot="button" data-variant={variant} data-size={size}
    className={buttonVariants({ variant, size, className })} {...props} />
}
