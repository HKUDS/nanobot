import type { Root } from "mdast";
import { codeText } from "micromark-core-commonmark";
import { factorySpace } from "micromark-factory-space";
import type { Code, Construct, Effects, State, Token, Tokenizer } from "micromark-util-types";
import type { Plugin } from "unified";
import type {} from "micromark-extension-math";

const BACKSLASH = 92;
const BACKTICK = 96;
const DOLLAR = 36;
const SPACE = 32;
const MATH_SIGNALS = new Set<Code>(Array.from("\\^_=+<>{}|", char => char.charCodeAt(0)));

interface TexMathOptions {
  allowUnclosedFlow?: boolean;
}

export const remarkTexMath: Plugin<[TexMathOptions?], Root> = function remarkTexMath(
  { allowUnclosedFlow = false } = {},
) {
  (this.data().micromarkExtensions ??= []).push({
    flow: {
      [BACKSLASH]: mathFlow(BACKSLASH, allowUnclosedFlow),
      [DOLLAR]: mathFlow(DOLLAR, allowUnclosedFlow),
    },
    text: {
      [BACKSLASH]: { name: "texMathText", tokenize: texText },
      [DOLLAR]: { name: "guardedDollarMathText", tokenize: dollarText },
    },
  });
};

function isLineEnding(code: Code): boolean {
  return code === -5 || code === -4 || code === -3;
}

function lineEnding(effects: Effects, code: Code) {
  effects.enter("lineEnding");
  effects.consume(code);
  effects.exit("lineEnding");
}

const nonLazyContinuation: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return code => {
      lineEnding(effects, code);
      return next => this.parser.lazy[this.now().line] ? nok(next) : ok(next);
    };
  },
};

function inlineStart(effects: Effects, open: State): State {
  return code => {
    effects.enter("mathText");
    effects.enter("mathTextSequence");
    effects.consume(code);
    return open;
  };
}

function inlineEnd(effects: Effects, code: Code, next: State): State {
  effects.consume(code);
  effects.exit("mathTextSequence");
  effects.exit("mathText");
  return next;
}

const dollarText: Tokenizer = function (effects, ok, nok) {
  let hasMathSignal = false;
  let previous: Code = null;
  let startsWithDigit = false;
  let escaped = false;
  let codeSpanEnd = 0;
  const codeSpan: Construct = {
    partial: true,
    tokenize(effects, ok, nok) {
      return codeText.tokenize.call(this, effects, code => {
        codeSpanEnd = this.events[this.events.length - 1][1].end.offset;
        return ok(code);
      }, nok);
    },
  };

  const consume = (code: Code) => {
    hasMathSignal ||= MATH_SIGNALS.has(code);
    previous = code;
    effects.consume(code);
  };
  const unmatchedBackticks: State = code => {
    if (code !== BACKTICK) return data(code);
    consume(code);
    return unmatchedBackticks;
  };
  const data: State = code => {
    if (code === null || isLineEnding(code)) {
      effects.exit("mathTextData");
      return nok(code);
    }
    if (!escaped && code === BACKTICK && this.now().offset >= codeSpanEnd) {
      return effects.check(codeSpan, data, unmatchedBackticks)(code);
    }
    if (!escaped && code === DOLLAR) {
      if (this.now().offset < codeSpanEnd) return nok(code);
      effects.exit("mathTextData");
      effects.enter("mathTextSequence");
      const reject = previous === null || previous === SPACE || (startsWithDigit && !hasMathSignal);
      return inlineEnd(effects, code, reject ? nok : ok);
    }
    escaped = !escaped && code === BACKSLASH;
    consume(code);
    return data;
  };
  return inlineStart(effects, code => {
    if (code === null || code === DOLLAR || code === SPACE || isLineEnding(code)) return nok(code);
    startsWithDigit = code >= 48 && code <= 57;
    effects.exit("mathTextSequence");
    effects.enter("mathTextData");
    return data(code);
  });
};

const texText: Tokenizer = (effects, ok, nok) => {
  let closeSequence: Token;
  const close: State = code => {
    if (code === 41 /* ) */) return inlineEnd(effects, code, ok);
    closeSequence.type = "mathTextData";
    return data(code);
  };
  const data: State = code => {
    if (code === null || code === BACKSLASH || isLineEnding(code)) {
      effects.exit("mathTextData");
      return between(code);
    }
    effects.consume(code);
    return data;
  };
  const between: State = code => {
    if (code === null) return nok(code);
    if (code === BACKSLASH) {
      closeSequence = effects.enter("mathTextSequence");
      effects.consume(code);
      return close;
    }
    if (isLineEnding(code)) {
      lineEnding(effects, code);
      return between;
    }
    // A TeX command can immediately follow the opener. Micromark rejects empty data tokens.
    effects.enter("mathTextData");
    return data(code);
  };
  return inlineStart(effects, code => {
    if (code !== 40 /* ( */) return nok(code);
    effects.consume(code);
    effects.exit("mathTextSequence");
    return between;
  });
};

// Both display syntaxes have a two-character fence. The opening sequence
// commits to flow; a failed closing attempt instead resumes literal content.
function flowFence(effects: Effects, tail: number, ok: State, nok: State): State {
  return code => {
    effects.enter("mathFlowFence");
    effects.enter("mathFlowFenceSequence");
    effects.consume(code);
    return next => {
      if (next !== tail) return nok(next);
      effects.consume(next);
      effects.exit("mathFlowFenceSequence");
      effects.exit("mathFlowFence");
      return ok;
    };
  };
}

function mathFlow(marker: typeof BACKSLASH | typeof DOLLAR, allowUnclosed: boolean): Construct {
  const dollar = marker === DOLLAR;
  const closing: Construct = {
    partial: true,
    tokenize: (effects, ok, nok) => flowFence(effects, dollar ? DOLLAR : 93 /* ] */, ok, nok),
  };
  return {
    name: dollar ? "dollarMathFlow" : "texMathFlow",
    concrete: true,
    tokenize(effects, ok, nok) {
      // Flow must end at EOL or EOF, even with Remend's synthetic link suffixes.
      const afterClose: State = code => code === null || isLineEnding(code) ? ok(code) : nok(code);
      const done: State = code => {
        effects.exit("mathFlow");
        return factorySpace(effects, afterClose, "whitespace")(code);
      };
      const newline: State = code => {
        lineEnding(effects, code);
        return start;
      };
      const escaped: State = code => {
        if (code === null || isLineEnding(code)) return content(code);
        effects.consume(code);
        return content;
      };
      const content: State = code => {
        if (code === null || isLineEnding(code) || code === marker) {
          effects.exit("mathFlowValue");
          return start(code);
        }
        effects.consume(code);
        return dollar && code === BACKSLASH ? escaped : content;
      };
      const literal: State = code => {
        effects.enter("mathFlowValue");
        effects.consume(code);
        return content;
      };
      const start: State = code => {
        if (code === null) return allowUnclosed ? done(code) : nok(code);
        if (isLineEnding(code)) {
          return allowUnclosed ? effects.check(nonLazyContinuation, newline, done)(code) : newline(code);
        }
        if (code === marker) return effects.attempt(closing, done, literal)(code);
        effects.enter("mathFlowValue");
        return content(code);
      };
      const afterOpen: State = code => dollar && code === DOLLAR ? nok(code) : start(code);
      const opening = flowFence(effects, dollar ? DOLLAR : 91 /* [ */, afterOpen, nok);
      return code => {
        effects.enter("mathFlow");
        return opening(code);
      };
    },
  };
}
