// SPDX-FileCopyrightText: 2026 André Fiedler
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'

const ROOT = new URL('../', import.meta.url)

/** Serves a minimal viewport and the real app modules to an isolated browser. */
async function serveViewport() {
    const server = createServer(async (request, response) => {
        const pathname = new URL(request.url, 'http://localhost').pathname
        if (pathname === '/') {
            response.setHeader('Content-Type', 'text/html')
            response.end(`<!doctype html><title>Viewport test</title>
                <script type="importmap">{"imports":{
                    "three":"/node_modules/three/build/three.module.js",
                    "three/addons/":"/node_modules/three/examples/jsm/"
                }}</script>
                <canvas style="width:300px;height:200px"></canvas>`)
            return
        }
        try {
            if (
                !pathname.startsWith('/src/') &&
                !pathname.startsWith('/node_modules/three/')
            ) {
                throw new Error('Unknown test resource')
            }
            response.setHeader('Content-Type', 'text/javascript')
            response.end(await readFile(new URL(`.${pathname}`, ROOT)))
        } catch {
            response.writeHead(404).end()
        }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { server, url: `http://127.0.0.1:${server.address().port}/` }
}

test(
    'egg viewport resizes outside observer delivery and stops after disposal',
    {
        skip: !process.env.EGG_SCENE_BROWSER_MODULE,
        timeout: 30_000
    },
    async () => {
        const { chromium } = await import(process.env.EGG_SCENE_BROWSER_MODULE)
        const { server, url } = await serveViewport()
        let browser
        try {
            browser = await chromium.launch({
                headless: true,
                executablePath: process.env.EGG_SCENE_BROWSER_EXECUTABLE
            })
            const page = await browser.newPage({ deviceScaleFactor: 2 })
            const errors = []
            page.on('pageerror', (error) => errors.push(error.message))
            await page.goto(url)
            const result = await page.evaluate(async () => {
                let delivering = false
                let writesDuringDelivery = 0
                let totalWrites = 0
                const Observer = window.ResizeObserver
                window.ResizeObserver = class extends Observer {
                    /** Marks the native observer delivery boundary. */
                    constructor(callback) {
                        super((entries, observer) => {
                            delivering = true
                            try {
                                callback(entries, observer)
                            } finally {
                                delivering = false
                            }
                        })
                    }
                }
                for (const dimension of ['width', 'height']) {
                    const descriptor = Object.getOwnPropertyDescriptor(
                        HTMLCanvasElement.prototype,
                        dimension
                    )
                    Object.defineProperty(
                        HTMLCanvasElement.prototype,
                        dimension,
                        {
                            ...descriptor,
                            /** Records actual drawing buffer writes, including renderer internals. */
                            set(value) {
                                totalWrites += 1
                                if (delivering) writesDuringDelivery += 1
                                descriptor.set.call(this, value)
                            }
                        }
                    )
                }
                const { EggScene } = await import('/src/EggScene.mjs')
                const canvas = document.querySelector('canvas')
                const scene = new EggScene(canvas)
                /** Waits for observer delivery and its following render frame. */
                const nextFrames = async () => {
                    for (let index = 0; index < 3; index += 1) {
                        await new Promise(requestAnimationFrame)
                    }
                }
                await nextFrames()
                const initialWrites = totalWrites
                const unchangedStart = totalWrites
                await nextFrames()
                const unchangedWrites = totalWrites - unchangedStart
                canvas.style.width = '400px'
                canvas.style.height = '250px'
                await nextFrames()
                const resized = {
                    width: canvas.width,
                    height: canvas.height,
                    aspect: scene.camera.aspect
                }
                // A display-scale change and several layout edits use the latest
                // dimensions together in a single drawing buffer update.
                Object.defineProperty(window, 'devicePixelRatio', {
                    configurable: true,
                    value: 1.5
                })
                const coalescedStart = totalWrites
                canvas.style.width = '410px'
                canvas.style.height = '260px'
                canvas.style.width = '420px'
                canvas.style.height = '280px'
                await nextFrames()
                const coalesced = {
                    width: canvas.width,
                    height: canvas.height,
                    aspect: scene.camera.aspect,
                    writes: totalWrites - coalescedStart
                }
                // Dispose with a newly queued observer update before its render frame.
                canvas.style.width = '450px'
                await new Promise((resolve) => {
                    const observer = new Observer(() => {
                        observer.disconnect()
                        scene.dispose()
                        resolve()
                    })
                    observer.observe(canvas)
                })
                const disposedStart = totalWrites
                await nextFrames()
                return {
                    writesDuringDelivery,
                    initialWrites,
                    unchangedWrites,
                    resized,
                    coalesced,
                    disposedWrites: totalWrites - disposedStart
                }
            })
            assert.equal(result.writesDuringDelivery, 0)
            assert.equal(result.initialWrites, 2)
            assert.equal(result.unchangedWrites, 0)
            assert.deepEqual(result.resized, {
                width: 800,
                height: 500,
                aspect: 1.6
            })
            assert.deepEqual(result.coalesced, {
                width: 630,
                height: 420,
                aspect: 1.5,
                writes: 2
            })
            assert.equal(result.disposedWrites, 0)
            assert.deepEqual(errors, [])
        } finally {
            await browser?.close()
            await new Promise((resolve) => server.close(resolve))
        }
    }
)
