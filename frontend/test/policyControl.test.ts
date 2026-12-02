import { assertEquals, assert } from "jsr:@std/assert@1"
import { actionAllowed, driveBlock, HEIGHT_RANGE, INITIAL_POLICY_STATE, modeName, PolicyControl, timingWarnings, type PolicyState, type PolicyStatus, type SimulationTiming } from "../src/core/policyControl.ts"

const status: PolicyStatus = { active: true, control_state: "unarmed", arm_pending: false, dry_run: true, fault_reason: null, feedback_received: true, simulation: false, feedback_age_ms: 3, imu_age_ms: 4, feedback_timeout_ms: 200, reference_source: "planner" }
const ready: PolicyState = { ...INITIAL_POLICY_STATE, required: true, stale: false, status, target: { run: "r1", policy: "g1soniccoordinator", movement: "movementmanager", hardware: "g1wholebodyconnection" } }

Deno.test("activation needs fresh feedback; damping remains available with stale state and pending activation", () => {
    assert(actionAllowed(ready, "activate"))
    assert(!actionAllowed({ ...ready, status: { ...status, imu_age_ms: 250 } }, "activate"))
    assert(!actionAllowed({ ...ready, status: { ...status, arm_pending: true } }, "activate"))
    assert(actionAllowed({ ...ready, stale: true, pending: "activate" }, "damping-stop"))
    assert(!actionAllowed({ ...ready, stale: true }, "activate"))
    assertEquals(driveBlock({ ...ready, status: { ...status, control_state: "control", dry_run: false } }), null)
    assert(driveBlock({ ...ready, status: { ...status, control_state: "control", dry_run: false, reference_source: "webxr_pose" } }))
})

const live: PolicyStatus = { ...status, simulation: true, control_state: "control", dry_run: false, mode: 0, mode_override: 1, mode_queue: [] }
const options = { modes: { IDLE: 0, SLOW_WALK: 1, IDEL_KNEEL: 6 }, clips: ["wave"], height: true }
const simulationTiming: SimulationTiming = { target_hz: 200, actual_hz: 200, real_time_factor: 1, physics_age_ms: 2, interval_p99_ms: 6, interval_max_ms: 8, work_overruns: 0, samples: 1000, sensor_age_ms: 30, sensor_work_ms: 40, sensor_error: null }
const policyTiming = { target_hz: 50, last_step_age_ms: 3, step_ms: { samples: 500, mean: 2, p99: 3, max: 4 }, start_interval_ms: { samples: 500, mean: 20, p99: 22, max: 24 } }

Deno.test("timing warnings distinguish fast inference from slow physics and never call missing data healthy", () => {
    const state = { ...ready, status: { ...live, policy_timing: policyTiming }, simulationTiming }
    assertEquals(timingWarnings(state), [])
    assert(timingWarnings({ ...state, simulationTiming: { ...simulationTiming, actual_hz: 97, real_time_factor: 0.485, interval_max_ms: 54 } }).some((warning) => warning.includes("clocks differ")))
    assert(timingWarnings({ ...state, simulationTiming: null }).includes("Simulation timing unavailable"))
    assert(timingWarnings({ ...state, status: { ...live } }).includes("Policy timing unavailable"))
    assertEquals(timingWarnings({ ...state, stale: true }), ["Control status is stale or unavailable"])
    assert(timingWarnings({ ...state, simulationTiming: { ...simulationTiming, sensor_error: "renderer stopped" } }).some((warning) => warning.includes("renderer stopped")))
    assert(timingWarnings({ ...state, status: { ...state.status, policy_timing: { ...policyTiming, step_ms: { ...policyTiming.step_ms, max: 40 } } } }).some((warning) => warning.includes("tick budget")))
})

Deno.test("stale hardware feedback blocks drive and motion changes without disabling stop", () => {
    const state = { ...ready, options, status: { ...live, simulation: false, feedback_age_ms: 300, policy_timing: policyTiming } }
    assert(driveBlock(state)?.includes("feedback"))
    for (const action of ["mode", "height", "clip"] as const) assert(!actionAllowed(state, action))
    assert(actionAllowed(state, "stop-motion"))
    assert(actionAllowed(state, "damping-stop"))
    assert(timingWarnings(state).some((warning) => warning.includes("feedback")))
})

Deno.test("policy settings require live planner control and advertised capabilities", () => {
    const state: PolicyState = { ...ready, status: live, options }
    for (const action of ["mode", "height", "clip"] as const) {
        assert(actionAllowed(state, action))
        assert(!actionAllowed({ ...state, stale: true }, action))
        assert(!actionAllowed({ ...state, pending: "activate" }, action))
        assert(!actionAllowed({ ...state, status: { ...live, dry_run: true } }, action))
        assert(!actionAllowed({ ...state, status: { ...live, arm_pending: true } }, action))
        assert(!actionAllowed({ ...state, status: { ...live, fault_reason: "stale feedback" } }, action))
        assert(!actionAllowed({ ...state, status: { ...live, reference_source: "webxr" } }, action))
        assert(!actionAllowed({ ...state, status: { ...live, reference_source: "stream" } }, action))
        assert(!actionAllowed({ ...state, options: null }, action))
    }
    assert(!actionAllowed({ ...state, options: { ...options, clips: [] } }, "clip"))
    assert(!actionAllowed({ ...state, options: { ...options, modes: {} } }, "mode"))
    assert(!actionAllowed({ ...state, options: { ...options, height: false } }, "height"))
    assert(actionAllowed({ ...state, status: { ...live, reference_source: "webxr" } }, "stop-motion"))
    assertEquals(modeName(state, 6), "Kneel")
    assertEquals(modeName(state, undefined), "Unknown")
})

type Call = { module: string; method: string; body: { run_id: string; kwargs: Record<string, unknown> } }
async function withBackend(test: (control: PolicyControl, server: {
    run: string; feedback: PolicyStatus; calls: Call[]
    intercept: (call: Call) => Promise<Response> | Response | undefined
}) => Promise<void>) {
    const oldFetch = globalThis.fetch
    const oldLocation = Object.getOwnPropertyDescriptor(globalThis, "location")
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/apps/controller/") })
    const server = {
        run: "r1", feedback: { ...live }, calls: [] as Call[],
        intercept: (_call: Call): Promise<Response> | Response | undefined => undefined,
    }
    const methods = ["activate", "set_locomotion_mode", "list_locomotion_modes", "set_base_height", "play_motion_clip", "list_motion_clips"]
    globalThis.fetch = (async (input, init) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith("/active")) return Response.json({ running: true, runId: server.run })
        if (path.endsWith("/modules")) return Response.json({ modules: [
            { id: "policy", class: "G1SonicCoordinator", namespace: null, rpcs: ["task_invoke", "describe_task", "set_estop"].map((name) => ({ name })) },
            { id: "movement", class: "MovementManager", namespace: null, rpcs: [] },
            { id: "sim", class: "MujocoSimModule", namespace: null, rpcs: [{ name: "timing" }] },
        ] })
        const [, module, wireMethod] = path.match(/\/modules\/([^/]+)\/rpcs\/(.+)$/)!
        const wireBody = JSON.parse(String(init?.body))
        if (module === "policy") {
            assert(["task_invoke", "describe_task", "set_estop"].includes(wireMethod))
            if (wireMethod !== "set_estop") assertEquals(wireBody.kwargs.task_name, "sonic")
        }
        if (wireMethod === "describe_task") return Response.json({ ok: true, result: { commands: Object.fromEntries(methods.map((name) => [name, {}])) } })
        const method = wireMethod === "task_invoke" ? wireBody.kwargs.method : wireMethod
        const body = wireMethod === "task_invoke" ? { ...wireBody, kwargs: wireBody.kwargs.kwargs } : wireBody
        const call = { module, method, body }
        server.calls.push(call)
        const intercepted = server.intercept(call)
        if (intercepted) return await intercepted
        if (call.body.run_id !== server.run) return Response.json({ error: "run changed" }, { status: 409 })
        const result = method === "status" ? server.feedback
            : method === "timing" ? simulationTiming
            : method === "list_locomotion_modes" ? options.modes
            : method === "list_motion_clips" ? options.clips : true
        return Response.json({ ok: true, result })
    }) as typeof fetch
    const control = new PolicyControl(() => {})
    try { await test(control, server) }
    finally {
        control.dispose()
        globalThis.fetch = oldFetch
        if (oldLocation) Object.defineProperty(globalThis, "location", oldLocation)
        else Reflect.deleteProperty(globalThis, "location")
    }
}

const mutations = (calls: Call[]) => calls.filter((call) => !["status", "timing", "list_locomotion_modes", "list_motion_clips"].includes(call.method))

Deno.test("coordinator damping bypasses navigation, stale telemetry and pending activation", async () => {
    await withBackend(async (control, server) => {
        control.state.set({ ...ready, stale: true, pending: "activate" })
        await control.act("damping-stop")
        assertEquals(mutations(server.calls), [{
            module: ready.target!.policy, method: "set_estop", body: { run_id: "r1", kwargs: { estopped: true } },
        }])
    })
})

Deno.test("a rejected damping stop is reported and never silently retried", async () => {
    await withBackend(async (control, server) => {
        await control.refresh()
        server.intercept = ({ method }) => method === "set_estop" ? Response.json({ error: "run changed" }, { status: 409 }) : undefined
        await control.act("damping-stop")
        assert(control.state.get().error?.includes("run changed"))
        assertEquals(mutations(server.calls).map((call) => call.method), ["set_estop"])
    })
})

Deno.test("an undiscovered or ambiguous SONIC endpoint cannot silently acknowledge damping", async () => {
    await withBackend(async (control, server) => {
        control.state.update({ required: true, target: null })
        await control.act("damping-stop")
        assert(control.state.get().error?.includes("Damping stop not sent"))
        assertEquals(mutations(server.calls), [])
    })
})

Deno.test("simulator diagnostics are run-bound and failures erase old readings", async () => {
    await withBackend(async (control, server) => {
        await control.refresh()
        assertEquals(control.state.get().simulationTiming, simulationTiming)
        assertEquals(server.calls.find((call) => call.method === "timing")?.body.run_id, "r1")
        server.intercept = ({ method }) => method === "timing" ? Response.json({ ok: false, error: "sim offline" }) : undefined
        await control.refresh()
        assertEquals(control.state.get().simulationTiming, null)
        assert(control.state.get().diagnosticsError?.includes("sim offline"))
        assert(actionAllowed(control.state.get(), "stop-motion"))
        assertEquals(mutations(server.calls), [])
    })
})

Deno.test("gait, height and clips use installed options and run-bound RPCs after cancelling navigation", async () => {
    await withBackend(async (control, server) => {
        await control.refresh()
        await control.refresh()
        assertEquals(control.state.get().options, options)
        assertEquals(server.calls.filter((call) => call.method === "list_motion_clips").length, 1)
        await control.act({ action: "mode", mode: "IDEL_KNEEL" })
        await control.act({ action: "height", height: 0.4 })
        assertEquals(control.state.get().notice, "Requested pelvis height 0.40 m")
        await control.act({ action: "height", height: null })
        await control.act({ action: "clip", name: "wave" })
        assertEquals(mutations(server.calls).map(({ module, method, body }) => [module, method, body.kwargs]), [
            ["movement", "stop_motion", {}], ["policy", "set_locomotion_mode", { mode: "IDEL_KNEEL" }],
            ["movement", "stop_motion", {}], ["policy", "set_base_height", { height: 0.4 }],
            ["movement", "stop_motion", {}], ["policy", "set_base_height", { height: -1 }],
            ["movement", "stop_motion", {}], ["policy", "play_motion_clip", { name: "wave" }],
        ])
        assert(server.calls.every((call) => call.body.run_id === "r1"))
        server.run = "r2"
        await control.refresh()
        assertEquals(control.state.get().notice, null)
        assertEquals(server.calls.filter((call) => call.method === "list_motion_clips").length, 2)
        assertEquals(mutations(server.calls).length, 8) // discovering a new run never reapplies commands
    })
})

Deno.test("invalid options, out-of-range heights and stale or WebXR-owned state send no mutations", async () => {
    await withBackend(async (control, server) => {
        await control.refresh()
        await control.act({ action: "mode", mode: "IDEL_LYING_FACE_DOWN" })
        await control.act({ action: "clip", name: "../../unknown" })
        for (const height of [NaN, Infinity, -1, HEIGHT_RANGE.min - 0.01, HEIGHT_RANGE.max + 0.01]) await control.act({ action: "height", height })
        control.state.update({ stale: true })
        await control.act({ action: "mode", mode: "SLOW_WALK" })
        control.state.update({ stale: false, status: { ...live, reference_source: "webxr" } })
        await control.act({ action: "clip", name: "wave" })
        assertEquals(mutations(server.calls), [])
    })
})

Deno.test("option discovery failures do not disable lifecycle controls and are retried read-only", async () => {
    await withBackend(async (control, server) => {
        server.intercept = ({ method }) => method === "list_motion_clips" ? Response.json({ ok: false, error: "catalog unavailable" }) : undefined
        await control.refresh()
        assert(!control.state.get().stale)
        assert(control.state.get().optionsError?.includes("catalog unavailable"))
        assert(actionAllowed(control.state.get(), "stop-motion"))
        assert(!actionAllowed(control.state.get(), "clip"))
        server.intercept = () => undefined
        await control.refresh()
        assertEquals(control.state.get().options, options)
        assertEquals(control.state.get().optionsError, null)
        assertEquals(mutations(server.calls), [])
    })
})

Deno.test("changing runs during an action rejects the old run without replaying it on the new robot", async () => {
    await withBackend(async (control, server) => {
        await control.refresh()
        server.intercept = ({ module }) => { if (module === "movement") server.run = "r2"; return undefined }
        await control.act({ action: "clip", name: "wave" })
        assert(control.state.get().stale)
        assert(control.state.get().error?.includes("run changed"))
        assertEquals(mutations(server.calls).map((call) => call.method), ["stop_motion"])
        await control.refresh()
        assertEquals(control.state.get().target?.run, "r2")
        assertEquals(mutations(server.calls).length, 1)
    })
})

Deno.test("damping stop preempts a clip request waiting on navigation; RPC failures are surfaced", async () => {
    await withBackend(async (control, server) => {
        await control.refresh()
        let release!: (response: Response) => void
        server.intercept = ({ module }) => module === "movement" ? new Promise<Response>((resolve) => { release = resolve }) : undefined
        const playing = control.act({ action: "clip", name: "wave" })
        assertEquals(control.state.get().pending, "clip")
        await control.act("damping-stop")
        release(Response.json({ ok: true, result: true }))
        await playing
        assertEquals(mutations(server.calls).map((call) => call.method), ["stop_motion", "set_estop"])
        assertEquals(control.state.get().pending, null)
        server.intercept = ({ method }) => method === "play_motion_clip" ? Response.json({ ok: false, error: "missing joint_pos.csv" }) : undefined
        await control.act({ action: "clip", name: "wave" })
        assert(control.state.get().error?.includes("missing joint_pos.csv"))
        assert(control.state.get().stale)
        assertEquals(control.state.get().notice, null)
    })
})

Deno.test("WebXR blueprint discovered by module; activation uses run-guarded RPCs, not native Pico or a custom control endpoint", async () => {
    const oldFetch = globalThis.fetch
    const calls: { path: string; body: Record<string, unknown> }[] = []
    let cleared = 0
    const policy = new PolicyControl(() => cleared++)
    const oldLocation = Object.getOwnPropertyDescriptor(globalThis, "location")
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/apps/controller/") })
    globalThis.fetch = ((input, init) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith("/active")) return Promise.resolve(Response.json({ running: true, runId: "r1", blueprint: "unitree-g1-sonic-webxr-teleop" }))
        if (path.endsWith("/modules")) return Promise.resolve(Response.json({ modules: [
            { id: "g1soniccoordinator", class: "G1SonicCoordinator", namespace: null, rpcs: [{ name: "task_invoke" }] },
            { id: "movementmanager", class: "MovementManager", namespace: null, rpcs: [] },
        ] }))
        const body = JSON.parse(String(init?.body))
        calls.push({ path, body })
        return Promise.resolve(Response.json({ ok: true, result: body.kwargs?.method === "status" ? status : path.endsWith("/describe_task") ? { commands: {} } : true }))
    }) as typeof fetch
    try {
        await policy.refresh()
        assertEquals(policy.state.get().target?.run, "r1")
        await policy.act("activate")
        assertEquals(calls.filter((call) => !call.path.endsWith("/describe_task") && (call.body.kwargs as Record<string, unknown>).method !== "status").map((call) => call.path.endsWith("/task_invoke") ? (call.body.kwargs as Record<string, unknown>).method : call.path.split("/rpcs/")[1]), ["stop_motion", "activate"])
        assert(calls.every((call) => call.body.run_id === "r1"))
        assert(cleared > 0)
        globalThis.fetch = (() => Promise.resolve(Response.json({ error: "run changed" }, { status: 409 }))) as typeof fetch
        await policy.act("activate")
        assert(policy.state.get().stale)
        assert(policy.state.get().error?.includes("run changed"))
    } finally {
        policy.dispose()
        globalThis.fetch = oldFetch
        if (oldLocation) Object.defineProperty(globalThis, "location", oldLocation)
        else Reflect.deleteProperty(globalThis, "location")
    }
})
