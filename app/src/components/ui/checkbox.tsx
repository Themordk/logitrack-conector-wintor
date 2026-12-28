import { cn } from '@/lib/utils';

interface CheckboxProps {
  checked: boolean;
  onChange: (valor: boolean) => void;
  disabled?: boolean;
  children: React.ReactNode;
  className?: string;
}

/** Caixa de seleção com rótulo clicável. */
export function Checkbox({ checked, onChange, disabled, children, className }: CheckboxProps) {
  return (
    <label className={cn('inline-flex cursor-pointer items-center gap-2 text-body text-foreground', disabled && 'cursor-not-allowed opacity-50', className)}>
      <input
        type="checkbox"
        className="h-4 w-4 rounded-sm border border-input bg-background accent-[hsl(var(--primary))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {children}
    </label>
  );
}
