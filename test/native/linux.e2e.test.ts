import { constants as fsConstants } from "node:fs"
import { open, readdir, readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import {
	EV_ABS,
	EV_KEY,
	EV_SYN,
	INPUT_EVENT_SIZE,
	SYN_REPORT,
} from "../../src/linux/index.js"
import { createInjector } from "../../src/injector.js"

const enabled =
	process.env.INJECT_NATIVE_E2E === "1" && process.platform === "linux"

const KEY_F24 = 194
const BTN_LEFT = 0x110
const ABS_X = 0
const ABS_Y = 1

interface NativeEvent {
	type: number
	code: number
	value: number
}

async function waitForEventNode(
	name: string,
	timeoutMs = 5000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs

	while (Date.now() < deadline) {
		const entries = await readdir("/sys/class/input")
		for (const entry of entries) {
			if (!entry.startsWith("event")) continue
			try {
				const deviceName = (
					await readFile(`/sys/class/input/${entry}/device/name`, "utf8")
				).trim()
				if (deviceName === name) return `/dev/input/${entry}`
			} catch {
				// Device may disappear while sysfs is being scanned.
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 20))
	}

	throw new Error(`Timed out waiting for evdev node for ${name}`)
}

const isKeyF24OrSyn = (event: NativeEvent) =>
	(event.type === EV_KEY && event.code === KEY_F24) ||
	(event.type === EV_SYN && event.code === SYN_REPORT)

const isPointerOrSyn = (event: NativeEvent) =>
	(event.type === EV_ABS && (event.code === ABS_X || event.code === ABS_Y)) ||
	(event.type === EV_KEY && event.code === BTN_LEFT) ||
	(event.type === EV_SYN && event.code === SYN_REPORT)

function collectMatchingEvents(
	buffer: Buffer,
	bytesRead: number,
	matches: (event: NativeEvent) => boolean,
	target: NativeEvent[],
): void {
	for (
		let offset = 0;
		offset + INPUT_EVENT_SIZE <= bytesRead;
		offset += INPUT_EVENT_SIZE
	) {
		const event = {
			type: buffer.readUInt16LE(offset + 16),
			code: buffer.readUInt16LE(offset + 18),
			value: buffer.readInt32LE(offset + 20),
		}
		if (matches(event)) {
			target.push(event)
		}
	}
}

async function readAvailableEvents(
	handle: Awaited<ReturnType<typeof open>>,
	matches: (event: NativeEvent) => boolean,
): Promise<NativeEvent[]> {
	const events: NativeEvent[] = []
	const buffer = Buffer.alloc(INPUT_EVENT_SIZE * 16)

	while (true) {
		try {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
			if (bytesRead === 0) break
			collectMatchingEvents(buffer, bytesRead, matches, events)
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === "EAGAIN" || code === "EWOULDBLOCK") break
			throw error
		}
	}

	return events
}

async function readEvents(
	handle: Awaited<ReturnType<typeof open>>,
	expectedCount: number,
	matches: (event: NativeEvent) => boolean = isKeyF24OrSyn,
	timeoutMs = 5000,
): Promise<NativeEvent[]> {
	const events: NativeEvent[] = []
	const deadline = Date.now() + timeoutMs

	while (Date.now() < deadline && events.length < expectedCount) {
		events.push(...(await readAvailableEvents(handle, matches)))
		if (events.length < expectedCount) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
	}

	if (events.length !== expectedCount) {
		throw new Error(
			`Expected ${expectedCount} events, received ${events.length}`,
		)
	}

	return events
}

async function withEventReader(
	run: (
		input: Awaited<ReturnType<typeof createInjector>>,
		eventHandle: Awaited<ReturnType<typeof open>>,
	) => Promise<void>,
): Promise<void> {
	const name = "inject-unified-input"
	const input = await createInjector("linux")

	try {
		const eventPath = await waitForEventNode(name)
		const eventHandle = await open(
			eventPath,
			fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
		)

		try {
			await run(input, eventHandle)
		} finally {
			await eventHandle.close()
		}
	} finally {
		input.destroy()
	}
}

describe.runIf(enabled)("Linux unified input native E2E", () => {
	it("delivers the exact emitted key frames through evdev", async () => {
		await withEventReader(async (input, eventHandle) => {
			const eventsPromise = readEvents(eventHandle, 4)

			input.injectKey(KEY_F24, true)
			input.injectKey(KEY_F24, false)

			await expect(eventsPromise).resolves.toEqual([
				{ type: EV_KEY, code: KEY_F24, value: 1 },
				{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				{ type: EV_KEY, code: KEY_F24, value: 0 },
				{ type: EV_SYN, code: SYN_REPORT, value: 0 },
			])
		})
	}, 15_000)

	it("emits one-unit ABS offsets for repeated coordinates without duplicate frames", async () => {
		await withEventReader(async (input, eventHandle) => {
			const expectPointerFrame = async (
				expected: NativeEvent[],
				action: () => void,
			) => {
				const eventsPromise = readEvents(
					eventHandle,
					expected.length,
					isPointerOrSyn,
					2500,
				)
				action()
				await expect(eventsPromise).resolves.toEqual(expected)
			}

			// Initial kernel absinfo values start at 0, so (0, 0) needs +1 offsets.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 1 },
					{ type: EV_ABS, code: ABS_X, value: 0 },
					{ type: EV_ABS, code: ABS_Y, value: 1 },
					{ type: EV_ABS, code: ABS_Y, value: 0 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(0, 0),
			)

			// Moving to new coordinates emits each axis once.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 32767 },
					{ type: EV_ABS, code: ABS_Y, value: 12345 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(32767, 12345),
			)

			// Repeating identical coordinates emits value - 1 before value on both axes.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 32766 },
					{ type: EV_ABS, code: ABS_X, value: 32767 },
					{ type: EV_ABS, code: ABS_Y, value: 12344 },
					{ type: EV_ABS, code: ABS_Y, value: 12345 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(32767, 12345),
			)

			// Repeating only X emits an offset only on X.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 32766 },
					{ type: EV_ABS, code: ABS_X, value: 32767 },
					{ type: EV_ABS, code: ABS_Y, value: 50000 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(32767, 50000),
			)

			// Repeating only Y emits an offset only on Y.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 1000 },
					{ type: EV_ABS, code: ABS_Y, value: 49999 },
					{ type: EV_ABS, code: ABS_Y, value: 50000 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(1000, 50000),
			)

			// Upper boundary (65535, 65535): first move, then repeat emits 65534 -> 65535.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 65535 },
					{ type: EV_ABS, code: ABS_Y, value: 65535 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(65535, 65535),
			)
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 65534 },
					{ type: EV_ABS, code: ABS_X, value: 65535 },
					{ type: EV_ABS, code: ABS_Y, value: 65534 },
					{ type: EV_ABS, code: ABS_Y, value: 65535 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(65535, 65535),
			)

			// injectMouseButton shares lastAbsX/lastAbsY with injectMouseAbsolute.
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 40000 },
					{ type: EV_ABS, code: ABS_Y, value: 20000 },
					{ type: EV_KEY, code: BTN_LEFT, value: 1 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseButton("left", true, 40000, 20000),
			)
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 39999 },
					{ type: EV_ABS, code: ABS_X, value: 40000 },
					{ type: EV_ABS, code: ABS_Y, value: 19999 },
					{ type: EV_ABS, code: ABS_Y, value: 20000 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseAbsolute(40000, 20000),
			)
			await expectPointerFrame(
				[
					{ type: EV_ABS, code: ABS_X, value: 39999 },
					{ type: EV_ABS, code: ABS_X, value: 40000 },
					{ type: EV_ABS, code: ABS_Y, value: 19999 },
					{ type: EV_ABS, code: ABS_Y, value: 20000 },
					{ type: EV_KEY, code: BTN_LEFT, value: 0 },
					{ type: EV_SYN, code: SYN_REPORT, value: 0 },
				],
				() => input.injectMouseButton("left", false, 40000, 20000),
			)

			// Confirm no trailing SYN_REPORT or duplicate events remain after the final step.
			await new Promise((resolve) => setTimeout(resolve, 50))
			await expect(
				readAvailableEvents(eventHandle, isPointerOrSyn),
			).resolves.toEqual([])
		})
	}, 15_000)
})
