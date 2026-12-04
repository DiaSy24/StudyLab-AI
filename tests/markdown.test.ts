import { describe, expect, it } from 'vitest';
import { renderStudyMarkdown } from '../src/lib/markdown';

describe('renderStudyMarkdown', () => {
  it('wraps markdown tables in .study-table-wrap and assigns balanced column width classes', () => {
    const md = [
      '| # | Alan | Detaylı Açıklama |',
      '| :---: | :--- | ---: |',
      '| 1 | Sinyal İşleme | Bu sütun oldukça uzun bir açıklama içerdiği için geniş sütun sınıfı almalıdır. |',
      '| 2 | Spektrum | Kısa |',
    ].join('\n');

    const html = renderStudyMarkdown(md);

    expect(html).toContain('<div class="study-table-wrap"><table>');
    expect(html).toContain('</table></div>');
    expect(html).toContain('<th class="study-col-compact" align="center">#</th>');
    expect(html).toContain('<th class="study-col-compact" align="left">Alan</th>');
    expect(html).toContain('<th class="study-col-wide" align="right">Detaylı Açıklama</th>');
    expect(html).toContain('<td class="study-col-compact" align="center">1</td>');
    expect(html).toContain('<td class="study-col-wide" align="right">');
  });

  it('assigns study-col-med for medium length columns', () => {
    const md = [
      '| Kod | Kategori Adı |',
      '| --- | --- |',
      '| A1 | Elektronik Destek |',
    ].join('\n');

    const html = renderStudyMarkdown(md);

    expect(html).toContain('<th class="study-col-compact">Kod</th>');
    expect(html).toContain('<th class="study-col-med">Kategori Adı</th>');
    expect(html).toContain('<td class="study-col-med">Elektronik Destek</td>');
  });

  it('renders tables containing inline KaTeX formulas and inline code cleanly', () => {
    const md = [
      '| Birim | Referansı Nedir? | Ne Anlatır? | Örnek |',
      '| --- | --- | --- | --- |',
      '| **dB** | Göreceli oran | $10\\log_{10}(P_2/P_1)$ güç oranı | `+3 dB` = 2× güç |',
      '| **dBm** | $1\\text{ mW}$ | $P_{\\text{dBm}} = 10\\log_{10}(P/1\\text{ mW})$ | `0 dBm = 1 mW` |',
      '| **dBFS** | Dijital tam ölçek | $|X[k]|$ spektrum genliği | `-6 dBFS` |',
    ].join('\n');

    const html = renderStudyMarkdown(md);

    expect(html).toContain('<div class="study-table-wrap"><table>');
    expect(html).not.toContain('@@MATH_BLOCK_');
    expect(html).toContain('class="katex"');
    expect(html).toContain('<code>+3 dB</code>');
    expect(html).toContain('<code>0 dBm = 1 mW</code>');
    expect(html).toContain('<th class="study-col-compact">Birim</th>');
    expect(html).toContain('<th class="study-col-wide">Ne Anlatır?</th>');
  });

  it('preserves ASCII diagrams and fenced code blocks inside pre > code', () => {
    const md = [
      '```text',
      '+--------+     +--------+',
      '| Anten  | --> |  ADC   |',
      '+--------+     +--------+',
      '```',
    ].join('\n');

    const html = renderStudyMarkdown(md);

    expect(html).toContain('<pre><code class="hljs language-text">');
    expect(html).toContain('| Anten  | --&gt; |  ADC   |');
    expect(html).toContain('</code></pre>');
  });
});
