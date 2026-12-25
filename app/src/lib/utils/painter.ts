import type { Effect, Ground, Look } from '#lib/types/backdrop.js'

import { FRAGMENT, VERTEX } from './backdrop-shader.js'

const GROUNDS: Record<Ground, number> = {
  plain: 0,
  image: 1,
  grain: 2,
  tabby: 3,
  drift: 4,
}
const EFFECTS: Record<Effect, number> = {
  none: 0,
  dither: 1,
  dots: 2,
}

/**
 * From empty to full, few enough that the dithering between them is seen.
 */
const GLYPHS = [' ', '.', ':', '+', '*', '#', '@']
const GLYPH = { width: 24, height: 40 }

const INK = { light: [0.09, 0.09, 0.09], dark: [0.94, 0.94, 0.94] } as const

const NAMES = [
  'size',
  'scale',
  'time',
  'ground',
  'effect',
  'cell',
  'strength',
  'blur',
  'ink',
  'dark',
  'image',
  'imageSize',
  'glyphs',
  'glyphCount',
] as const

type Place = (typeof NAMES)[number]

export interface Frame {
  /**
   * CSS pixels.
   */
  width: number
  height: number
  scale: number
  seconds: number
  dark: boolean
}

function shaderOf(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('No shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  return shader
}

function programOf(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram()
  gl.attachShader(program, shaderOf(gl, gl.VERTEX_SHADER, VERTEX))
  gl.attachShader(program, shaderOf(gl, gl.FRAGMENT_SHADER, FRAGMENT))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) ?? 'Not linked')
  }
  return program
}

function drawGlyphs(): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = GLYPH.width * GLYPHS.length
  canvas.height = GLYPH.height
  const context = canvas.getContext('2d')
  if (!context) return canvas
  context.font = `600 ${GLYPH.height * 0.86}px ui-monospace, monospace`
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  for (const [index, glyph] of GLYPHS.entries()) {
    context.fillText(
      glyph,
      (index + 0.5) * GLYPH.width,
      GLYPH.height * 0.52,
    )
  }
  return canvas
}

/**
 * Draws a ground on a canvas. It knows nothing of where the canvas is or
 * when it is to be drawn again.
 */
export class Painter {
  readonly #gl: WebGL2RenderingContext
  readonly #places: Record<Place, WebGLUniformLocation | null>
  readonly #image: WebGLTexture
  #size: readonly [number, number] = [1, 1]
  #shown: ImageBitmap | undefined

  /**
   * Fails where nothing can be drawn this way.
   */
  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      powerPreference: 'low-power',
    })
    if (!gl) throw new Error('No WebGL')
    this.#gl = gl
    const program = programOf(gl)
    gl.useProgram(program)
    this.#places = Object.fromEntries(
      NAMES.map((name) => [name, gl.getUniformLocation(program, name)]),
    ) as Record<Place, WebGLUniformLocation | null>
    this.#image = this.#texture(0)
    this.#texture(1)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      drawGlyphs(),
    )
    gl.uniform1i(this.#places.image, 0)
    gl.uniform1i(this.#places.glyphs, 1)
    gl.uniform1f(this.#places.glyphCount, GLYPHS.length)
  }

  #texture(unit: number): WebGLTexture {
    const gl = this.#gl
    const texture = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) {
      gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE)
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    return texture
  }

  show(image: ImageBitmap | undefined) {
    if (!image || image === this.#shown) return
    const gl = this.#gl
    this.#shown = image
    this.#size = [image.width, image.height]
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.#image)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      image,
    )
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      gl.LINEAR_MIPMAP_LINEAR,
    )
  }

  paint(look: Look, frame: Frame) {
    const gl = this.#gl
    const at = this.#places
    const width = Math.max(1, Math.round(frame.width * frame.scale))
    const height = Math.max(1, Math.round(frame.height * frame.scale))
    if (this.canvas.width !== width) this.canvas.width = width
    if (this.canvas.height !== height) this.canvas.height = height
    gl.viewport(0, 0, width, height)
    gl.uniform2f(at.size, width, height)
    gl.uniform1f(at.scale, frame.scale)
    gl.uniform1f(at.time, frame.seconds)
    gl.uniform1i(at.ground, GROUNDS[look.ground])
    gl.uniform1i(at.effect, EFFECTS[look.effect])
    gl.uniform1f(at.cell, look.cell)
    gl.uniform1f(at.strength, look.strength)
    gl.uniform1f(at.blur, look.blur)
    gl.uniform3fv(at.ink, INK[frame.dark ? 'dark' : 'light'])
    gl.uniform1f(at.dark, frame.dark ? 1 : 0)
    gl.uniform2fv(at.imageSize, this.#size)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  dispose() {
    this.#gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
