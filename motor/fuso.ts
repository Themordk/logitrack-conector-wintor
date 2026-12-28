/**
 * Fuso horário.
 *
 * O driver do Oracle entrega datas (DATE) no fuso do processo. Num servidor com o Windows em
 * outro fuso, um pedido de 10/02 chegaria ao WMS como 09/02. Por isso o conector fixa o fuso
 * da FILIAL (configuração "fuso") antes de ler qualquer data, seja qual for o do Windows.
 */
const fusoDoSistema = Intl.DateTimeFormat().resolvedOptions().timeZone;
const deslocamentoDoSistema = -new Date().getTimezoneOffset();

export function fusoValido(fuso: string): boolean {
  try {
    new Intl.DateTimeFormat('pt-BR', { timeZone: fuso });
    return /^[A-Za-z_]+(\/[A-Za-z_+\-0-9]+)*$/.test(fuso);
  } catch {
    return false;
  }
}

/** Diferença para o UTC, em minutos (Brasília = -180). */
export function deslocamentoMin(fuso: string, quando = new Date()): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: fuso, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(quando).map((x) => [x.type, Number(x.value)]),
  ) as Record<string, number>;
  const local = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  return Math.round((local - Math.floor(quando.getTime() / 1000) * 1000) / 60_000);
}

/** Fixa o fuso do processo. Lança erro se o ambiente ignorar (nunca seguir com data errada). */
export function aplicarFuso(fuso: string): void {
  process.env.TZ = fuso;
  const agora = new Date();
  const obtido = -agora.getTimezoneOffset();
  const esperado = deslocamentoMin(fuso, agora);
  if (obtido !== esperado) throw new Error(`Não foi possível fixar o fuso ${fuso} (esperado ${esperado} min, obtido ${obtido} min).`);
}

export function situacaoFuso(fuso: string): { fuso: string; sistema: string; igual: boolean } {
  return { fuso, sistema: fusoDoSistema, igual: deslocamentoDoSistema === deslocamentoMin(fuso) };
}
