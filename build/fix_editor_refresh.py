import io
import sys

path = 'worker.js'
source = io.open(path, encoding='utf-8').read()

# 1. The body a push sends becomes its own function, with the execution type as the
#    one field that says what Kaggle does with it.
head = ("  const shape = String(env.KAGGLE_MACHINE_SHAPE || 'NvidiaTeslaT4').trim();\n"
        "  const body = {\n")
start = source.index(head)
end_marker = "\n  };\n\n  const intended = gpuKernelScript("
end = source.index(end_marker, start)
body_text = source[start + len(head) - len("  const body = {\n"):end]

helper = (
    "// The body a push sends. The one field that decides what Kaggle does with it is\n"
    "// kernelExecutionType: SAVE_AND_RUN_ALL creates the version and boots it, while\n"
    "// QUICK_SAVE writes the version and queues nothing - which is how the editor's copy\n"
    "// is brought up to the current boot without spending a run.\n"
    "function kernelBody(auth, env, mode, force) {\n"
    "  const shape = String(env.KAGGLE_MACHINE_SHAPE || 'NvidiaTeslaT4').trim();\n"
    "  const body = {" + body_text.replace("    kernelExecutionType: 'SAVE_AND_RUN_ALL',\n", '') + "\n  };\n"
    "  body.kernelExecutionType = mode;\n"
    "  return body;\n"
    "}\n\n"
    "// One push to Kaggle, read the way Kaggle answers one: HTTP 200 is not a started\n"
    "// run, and a refusal arrives in the body with errorNullable set and versionNumber 0.\n"
    "async function pushKernel(auth, body) {\n"
    "  try {\n"
    "    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/push', {\n"
    "      method: 'POST',\n"
    "      headers: { 'content-type': 'application/json', authorization: auth.header },\n"
    "      body: JSON.stringify(body),\n"
    "    });\n"
    "    const said = (await answer.text()).slice(0, 400);\n"
    "    let refusal = '';\n"
    "    try {\n"
    "      const read = JSON.parse(said);\n"
    "      refusal = String((read && (read.error || read.errorNullable || read.failureMessage)) || '').trim();\n"
    "    } catch (err) {}\n"
    "    return { ok: Boolean(answer.ok) && !refusal, said, refusal, reached: true };\n"
    "  } catch (err) {\n"
    "    return { ok: false, said: String((err && err.message) || err), refusal: '', reached: false };\n"
    "  }\n"
    "}\n\n")

source = source[:start] + (
    "  const shape = String(env.KAGGLE_MACHINE_SHAPE || 'NvidiaTeslaT4').trim();\n"
    "  const body = kernelBody(auth, env, 'SAVE_AND_RUN_ALL', force);\n\n"
    "  const intended = gpuKernelScript(") + source[end + len(end_marker):]

source = source.replace("async function startGpu(request, env, url) {",
                        helper + "async function startGpu(request, env, url) {", 1)

# 2. The editor route refreshes a saved copy that is not this boot before it answers.
old_editor = """  if (!batch) {
    return json({
      configured: true,
      started: false,
      route: 'editor',
      editor: '/edit',
      status: held.run,
      quota: await kaggleQuota(auth),
      stored: listed,
      note: 'The boot has only ever run in the editor: open the editor, set Session options '
        + 'to GPU T4 x2, and press Run All. That session is Kaggle\\'s interactive allowance, '
        + 'separate from the two batch sessions the queue is using. The batch push is the '
        + 'fallback - press with ?batch=1 - and Kaggle answers that one itself.',
    });
  }
"""
new_editor = """  if (!batch) {
    // The editor opens the saved copy, never this template: a version an editor saved
    // with an older cell is the one it would run. So a copy that is not this boot is
    // written first with Quick Save, which creates the version and queues no session,
    // and the editor then opens the boot the runs are started from.
    const ready = Boolean(listed && listed.sameAsVersion16 && listed.gpuOn && listed.hasKernelspec);
    let refreshed = false;
    let version = null;
    let said = '';
    if (!ready) {
      const attempt = await pushKernel(auth, kernelBody(auth, env, 'QUICK_SAVE', false));
      said = attempt.said;
      if (!attempt.ok) {
        return json({
          configured: true,
          started: false,
          route: 'editor',
          editor: '/edit',
          refreshed: false,
          error: 'Kaggle refused the save the editor copy needs: ' + (attempt.refusal || attempt.said),
          said: attempt.said,
          quota: await kaggleQuota(auth),
          stored: listed,
        }, attempt.refusal ? 429 : 502);
      }
      refreshed = true;
      try {
        version = Number(JSON.parse(said || '{}').versionNumber) || null;
      } catch (err) {}
    }
    return json({
      configured: true,
      started: false,
      route: 'editor',
      editor: '/edit',
      refreshed,
      version,
      status: held.run,
      quota: await kaggleQuota(auth),
      stored: listed,
      note: ready
        ? 'The saved copy is this boot, so the editor opens it as it is: open the editor, set '
          + 'Session options to GPU T4 x2, and press Run All. That session is Kaggle\\'s interactive '
          + 'allowance, separate from the batch sessions the queue is using.'
        : 'The saved copy was not this boot, so version ' + (version || '?') + ' was written with '
          + 'Quick Save: no session was queued, and the editor now opens the same boot the runs '
          + 'start from. Open the editor and press Run All.',
      said,
    });
  }
"""
if old_editor not in source:
    print('the editor branch did not match')
    sys.exit(1)
source = source.replace(old_editor, new_editor, 1)

# 3. The run's own push uses the same helper.
old_push = """  let pushed = null;
  let said = '';
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth.header },
      body: JSON.stringify(body),
    });
    said = (await answer.text()).slice(0, 400);
    // HTTP 200 is not a started run: Kaggle answers a refusal in the body, with
    // errorNullable set and versionNumber 0. "Maximum batch GPU session count of 2
    // reached" arrived exactly like that, and the page called it a start.
    let refusal = '';
    try {
      const body = JSON.parse(said);
      refusal = String((body && (body.error || body.errorNullable || body.failureMessage)) || '').trim();
    } catch (err) {}
    pushed = answer.ok && !refusal;
    if (!answer.ok || refusal) {
      return json({
        configured: true,
        started: false,
        error: 'Kaggle refused the run: ' + (refusal || said),
        said,
      }, refusal ? 429 : 502);
    }
  } catch (err) {
    return json({ configured: true, started: false, error: 'Could not reach Kaggle: ' + (err && err.message) }, 502);
  }
"""
new_push = """  let pushed = null;
  let said = '';
  const attempt = await pushKernel(auth, body);
  said = attempt.said;
  pushed = attempt.ok;
  if (!attempt.ok) {
    if (!attempt.reached) {
      return json({ configured: true, started: false, error: 'Could not reach Kaggle: ' + attempt.said }, 502);
    }
    return json({
      configured: true,
      started: false,
      error: 'Kaggle refused the run: ' + (attempt.refusal || attempt.said),
      said: attempt.said,
    }, attempt.refusal ? 429 : 502);
  }
"""
if old_push not in source:
    print('the push block did not match')
    sys.exit(1)
source = source.replace(old_push, new_push, 1)

io.open(path, 'w', encoding='utf-8', newline='\n').write(source)
print('kernelBody, pushKernel and the editor refresh are in')
sys.exit(0)
