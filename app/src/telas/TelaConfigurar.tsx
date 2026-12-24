import { Cabecalho, Rodape } from '@/components/Cabecalho';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ds';
import { conector } from '@/lib/conector';
import type { StatusGeral } from '@/lib/tipos';

const Codigo = ({ children }: { children: string }) => (
  <code className="selecionavel mt-1 block overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-caption text-foreground">{children}</code>
);

/** Instalado e sem configuração (ou com erro nela). O assistente de configuração chega na 0.6. */
export function TelaConfigurar({ status }: { status: StatusGeral }) {
  const c = status.conector!;
  const comErro = c.fase === 'erro';
  return (
    <div className="flex h-full flex-col">
      <Cabecalho status={status} />
      <main className="flex-1 overflow-auto px-6 py-6">
        <div className={`max-w-2xl rounded-lg border p-4 ${comErro ? 'border-danger/25 bg-danger/10' : 'border-warning/25 bg-warning/10'}`}>
          <h2 className="text-heading-sm text-foreground">{comErro ? 'O conector não conseguiu iniciar' : 'Falta configurar o conector'}</h2>
          <p className="selecionavel mt-2 whitespace-pre-line text-body-sm text-muted-foreground">{c.mensagem}</p>
          <p className="mt-2 text-body-sm text-muted-foreground">O serviço está ligado e tenta de novo sozinho a cada 30 segundos.</p>
        </div>
        {!comErro && (
          <SectionCard className="mt-6 max-w-2xl" title="Como configurar nesta versão" description="Feito pela pessoa que está implantando, uma vez só.">
            <ol className="list-decimal space-y-4 pl-5 text-body-sm text-foreground">
              <li>
                Copie o arquivo de exemplo para o lugar abaixo e preencha o servidor do Oracle, o esquema e a filial.
                <Codigo>{c.configuracao}</Codigo>
              </li>
              <li>
                Abra o Prompt de Comando como administrador e informe a senha do Oracle e a chave de API.
                <Codigo>{'"C:\\Program Files\\CORE LogiTrack - Conector Winthor\\servico\\conector.exe" configurar'}</Codigo>
              </li>
              <li>
                Confira se está tudo certo.
                <Codigo>{'"C:\\Program Files\\CORE LogiTrack - Conector Winthor\\servico\\conector.exe" diagnostico'}</Codigo>
              </li>
            </ol>
          </SectionCard>
        )}
      </main>
      <Rodape status={status}>
        <Button size="sm" variant="outline" onClick={() => conector.abrirLogs()}>Abrir logs</Button>
      </Rodape>
    </div>
  );
}
