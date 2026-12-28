import { cn } from '@/lib/utils';

/** Resultado ou aviso que fica na tela, ao contrário do Aviso, que some. */
export function Quadro({ tom, titulo, texto, children }: { tom: 'success' | 'warning' | 'danger'; titulo: string; texto: string; children?: React.ReactNode }) {
  const cores = { success: 'border-success/25 bg-success/10', warning: 'border-warning/25 bg-warning/10', danger: 'border-danger/25 bg-danger/10' };
  return (
    <div role={tom === 'danger' ? 'alert' : 'status'} className={cn('rounded-lg border p-4', cores[tom])}>
      <p className="text-body font-medium text-foreground">{titulo}</p>
      <p className="selecionavel mt-1 whitespace-pre-line text-body-sm text-muted-foreground">{texto}</p>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}
