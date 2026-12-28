import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Cabecalho, Rodape } from '@/components/Cabecalho';
import { Button } from '@/components/ui/button';
import { conector } from '@/lib/conector';
import type { StatusGeral } from '@/lib/tipos';

/** O serviço não responde ou ainda não tem configuração: nada vai do Winthor para o WMS. */
export function TelaServico({ status, aoAtualizar }: { status: StatusGeral; aoAtualizar: () => void }) {
  const [iniciando, setIniciando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  const naoInstalado = status.servico === 'nao_instalado';
  const subindo = status.servico === 'rodando' || status.servico === 'iniciando';

  async function iniciar() {
    setIniciando(true);
    setErro(null);
    try {
      const r = await conector.iniciarServico();
      if (!r.ok && r.codigo !== 'CANCELADO') setErro(r.mensagem ?? 'Não foi possível iniciar o serviço.');
      aoAtualizar();
    } finally {
      setIniciando(false);
    }
  }

  const titulo = naoInstalado ? 'O serviço do conector não está instalado' : subindo ? 'O serviço do conector está iniciando' : 'O serviço do conector está parado';
  const texto = naoInstalado
    ? 'Instale o conector de novo. A configuração e a fila deste computador são mantidas.'
    : subindo
      ? 'Aguarde alguns segundos. Se esta mensagem continuar, abra os logs.'
      : 'Enquanto ele estiver parado, nada vai do Winthor para o WMS. O Windows vai pedir permissão de administrador para iniciar.';

  return (
    <div className="flex h-full flex-col">
      <Cabecalho status={status} />
      <main className="flex-1 overflow-auto px-6 py-6">
        <div className="max-w-xl rounded-lg border border-danger/25 bg-danger/10 p-4">
          <h2 className="text-heading-sm text-foreground">{titulo}</h2>
          <p className="mt-2 text-body-sm text-muted-foreground">{texto}</p>
          {status.erro && subindo && <p className="selecionavel mt-2 text-caption text-muted-foreground">Detalhe: {status.erro}</p>}
        </div>
        {erro && <p role="alert" className="mt-3 max-w-xl text-body-sm text-danger">{erro}</p>}
        <div className="mt-6 flex gap-2">
          {!naoInstalado && !subindo && (
            <Button onClick={iniciar} disabled={iniciando}>
              {iniciando && <Loader2 className="animate-spin" aria-hidden="true" />}
              Iniciar serviço
            </Button>
          )}
          <Button variant="outline" onClick={() => conector.abrirLogs()}>Abrir logs</Button>
        </div>
      </main>
      <Rodape status={status} />
    </div>
  );
}
