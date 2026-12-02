/**
 * Stop lists and token predicates of the research repo's link classifier (`xla.linkclf.STOP`, `is_punct`), which decide
 * function vs content: unaligned spans that are all stop-words are `function` 94% of the time, omissions/additions 0–4%.
 */

const ZH = `的 了 把 被 在 是 等 着 过 地 得 之 和 与 及 或 而 也 都 就 才 很 更 最 不 没 没有 吗 呢 吧 啊 这 那 这个 那个 一 个 一个
对 对于 向 从 到 给 为 为了 以 以及 并 并且 但 但是 因为 所以 如果 虽然 可以 能 会 应该 已经 曾 将 要 有 使 让 由 于
中 上 下 内 里 之前 之后 所 其 该 此 本 各 每 们 位 只 件 条 张 次 种 些 即 则 却 仍 又 再 还 正 正在 被 将
来 去 呀 嘛 哦 吧 了 么 什么 怎么 如何 哪 哪里 谁 它 他 她 我 你 您 我们 你们 他们 她们 它们 自己 其中 关于 根据
由于 尽管 然而 因此 而且 不仅 不过 除了 作为 通过 随着 直到 当 比 跟 同 像 似 般 之一 这些 那些 所有 全部
， 。 、 ； ： ？ ！ “ ” ‘ ’ （ ） 《 》 — … · , . ; : ? ! ( )`
const EN = `a an the of to in on at by for with from as and or but nor not no is are was were be been being am has have had
do does did will would shall should can could may might must that which who whom whose this these those it its
he she they them him his her their there here than then so such if when while because although though into
onto over under up down out off about after before between through during without within against toward towards
upon also very just 's n't i we you me us my our your yours mine own one ones any some all each every both either
neither whether where why how what per via 'll 'd 're 've`
const DE = `der die das des dem den ein eine einer eines einem einen und oder aber nicht kein keine keinen keinem keiner
zu in im an am auf aus bei mit nach von vom seit über unter für durch gegen ohne um bis ist sind war waren wird
werden wurde wurden hat haben hatte hatten sein seine seiner seinen seinem ihr ihre ihrer ihren ihrem sich es er
sie wir ich du dass daß ob wenn als wie da weil so auch noch schon nur sehr dies diese dieser dieses diesem diesen
jener jene man zum zur ins beim vor hinter neben zwischen während wegen trotz statt kann können konnte könnte muss
müssen soll sollen sollte will wollen darf dürfen mag möchte würde würden lässt lassen mein meine dein unser unsere
euer ihr denn doch ja nein mehr sowie bzw etwa dort hier dann daher deshalb damit indem sodass obwohl falls jedoch
wer was wo wann warum welche welcher welches alle jeder jede jedes einige mehrere viele`

const STOP: Record<string, ReadonlySet<string>> = {
  zh: new Set(ZH.split(/\s+/)),
  en: new Set(EN.split(/\s+/)),
  de: new Set(DE.split(/\s+/)),
}

/** Every character is Unicode punctuation or a symbol (Python: category P* / S*). */
export function isPunct(tok: string): boolean {
  return tok.length > 0 && /^[\p{P}\p{S}]+$/u.test(tok)
}

/** Stop-word or punctuation in the language's list (`t.lower() in STOP[lang] or is_punct(t)`). */
export function isStop(tok: string, lang: string): boolean {
  return (STOP[lang]?.has(tok.toLowerCase()) ?? false) || isPunct(tok)
}

/** At least one CJK ideograph. */
export const hasCjk = (s: string) => /[㐀-䶿一-鿿]/.test(s)
