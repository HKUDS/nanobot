import type { Root } from "mdast";
import type { Code, Construct, Extension, State, Tokenizer } from "micromark-util-types";
import type { Plugin } from "unified";
import type {} from "micromark-extension-gfm-autolink-literal";
const CJK_PUNCTUATION = /[。，、；：！？（）【】《》「」『』“”‘’]/u;
const TRAILING_MARKERS = /[?!.,:*_~]/u;
const matches = (code: Code, re: RegExp) => code !== null && code >= 0 && re.test(String.fromCodePoint(code));
const cjkTrail: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return start;
    function start(code: Code) {
      if (matches(code, CJK_PUNCTUATION)) return ok(code);
      if (!matches(code, TRAILING_MARKERS)) return nok(code);
      effects.enter("data");
      effects.consume(code);
      return scan;
    }
    function scan(code: Code): ReturnType<State> {
      if (matches(code, CJK_PUNCTUATION)) { effects.exit("data"); return ok(code); }
      if (matches(code, TRAILING_MARKERS)) { effects.consume(code); return scan; }
      return nok(code);
    }
  },
};
function boundCjkAutolink(construct: Construct): Construct {
  if (construct.name !== "protocolAutolink" && construct.name !== "wwwAutolink") return construct;
  const tokenType = construct.name === "wwwAutolink" ? "literalAutolinkWww" : "literalAutolinkHttp";
  const cjkAutolink: Construct = {
    ...construct,
    tokenize(effects, ok, nok) {
      return construct.tokenize.call(this, effects, code =>
        CJK_PUNCTUATION.test(this.sliceSerialize(this.events[this.events.length - 1][1])) ? ok(code) : nok(code), nok);
    },
  };
  const tokenize: Tokenizer = function (effects, ok, nok) {
    return effects.check(cjkAutolink, start, code => construct.tokenize.call(this, effects, ok, nok)(code));
    function start(code: Code) { effects.enter("literalAutolink"); effects.enter(tokenType); return scan(code); }
    function scan(code: Code): ReturnType<State> { return effects.check(cjkTrail, end, consume)(code); }
    function consume(code: Code) { effects.consume(code); return scan; }
    function end(code: Code) { effects.exit(tokenType); effects.exit("literalAutolink"); return ok(code); }
  };
  return { ...construct, tokenize };
}
export const remarkCjkAutolinks: Plugin<[], Root> = function () {
  const data = this.data();
  data.micromarkExtensions = data.micromarkExtensions?.map((extension): Extension => {
    if (!extension.text) return extension;
    const text = { ...extension.text };
    for (const code of [72, 104, 87, 119]) {
      const c = text[code];
      if (c) text[code] = Array.isArray(c) ? c.map(boundCjkAutolink) : boundCjkAutolink(c);
    }
    return { ...extension, text };
  });
};
