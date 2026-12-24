import { useEffect } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { toneText, type Tone } from '@/components/ds';

export interface AvisoDados {
  tom: Tone;
  texto: string;
}

/** Aviso flutuante no canto, que some sozinho (o "toast" do aplicativo). */
export function Aviso({ aviso, aoFechar }: { aviso: AvisoDados | null; aoFechar: () => void }) {
  useEffect(() => {
    if (!aviso) return;
    const id = window.setTimeout(aoFechar, aviso.tom === 'danger' ? 10000 : 5000);
    return () => window.clearTimeout(id);
  }, [aviso, aoFechar]);

  if (!aviso) return null;
  return (
    <div
      role="status"
      className="fixed bottom-20 right-4 z-50 flex max-w-sm items-start gap-3 rounded-lg border border-border bg-card px-4 py-3 shadow-overlay"
    >
      <p className={cn('text-body-sm', aviso.tom === 'danger' ? toneText.danger : 'text-foreground')}>{aviso.texto}</p>
      <button
        type="button"
        aria-label="Fechar aviso"
        onClick={aoFechar}
        className="shrink-0 rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
