import type { Effect, Ground, Look } from '#lib/types/backdrop.js'

import { FRAGMENT, VERTEX } from './backdrop-shader.js'
import { glyphSheet } from './glyphs.js'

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
  'before',
  'beforeSize',
  'shown',
  'glyphs',
] as const

type Place = (typeof NAMES)[number]

interface Frame {
  /**
   * CSS pixels.
   */
  width: number
  height: number
  scale: number
  seconds: number
  dark: boolean
  /**
   * How far the letters have come in, or the image has given way to the
   * next, from 0 to 1. All the way when left out.
   */
  shown?: number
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

/**
 * Draws a ground on a canvas. It knows nothing of where the canvas is or
 * when it is to be drawn again.
 */
export class Painter {
  readonly #gl: WebGL2RenderingContext
  readonly #places: Record<Place, WebGLUniformLocation | null>
  #image: WebGLTexture
  #size: readonly [number, number] = [1, 1]
  /**
   * The one before, for as long as it gives way. Without a size there was
   * none.
   */
  #before: WebGLTexture
  #beforeSize: readonly [number, number] = [0, 0]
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
    this.#before = this.#texture(2)
    this.#texture(1)
    const { width, height, dots } = glyphSheet()
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      width,
      height,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      dots,
    )
    gl.uniform1i(this.#places.image, 0)
    gl.uniform1i(this.#places.glyphs, 1)
    gl.uniform1i(this.#places.before, 2)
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

  /**
   * Whether it is another one than before.
   */
  show(image: ImageBitmap | undefined): boolean {
    if (!image || image === this.#shown) return false
    const gl = this.#gl
    const last = this.#image
    this.#image = this.#before
    this.#before = last
    this.#beforeSize = this.#shown ? this.#size : [0, 0]
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.#before)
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
    return true
  }

  #fit({ width, height, scale }: Frame): [number, number] {
    const x = Math.max(1, Math.round(width * scale))
    const y = Math.max(1, Math.round(height * scale))
    if (this.canvas.width !== x) this.canvas.width = x
    if (this.canvas.height !== y) this.canvas.height = y
    this.#gl.viewport(0, 0, x, y)
    return [x, y]
  }

  paint(look: Look, frame: Frame) {
    const { shown = 1 } = frame
    if (shown === 1) this.#beforeSize = [0, 0]
    const gl = this.#gl
    const at = this.#places
    gl.uniform2f(at.size, ...this.#fit(frame))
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
    gl.uniform2fv(at.beforeSize, this.#beforeSize)
    gl.uniform1f(at.shown, shown)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  dispose() {
    this.#gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
