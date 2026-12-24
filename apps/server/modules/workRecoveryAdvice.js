'use strict';

const native = require('./requestExecutionContext');

// The native handler owns the model call. No history, original prompt, tool
// content, agent secrets, identifiers or free-form output cross this boundary.
async function advise({ chat, config, signal, fence, workspace, workId, evidence, tasks, sink, signed=false, providerIssue }) {
    const unknown = evidence.filter(row => row.state === 'unknown');
    const facts = {
        unknownEffects: unknown.length,
        hostReturns: unknown.filter(row => row.host === 'host_returned').length,
        hostErrors: unknown.filter(row => row.host === 'host_error').length,
        linkedTasks: tasks.length,
        archivedTasks: tasks.filter(task => task.revision === 1).length,
        savedReply: false,
        ...(signed && {signedBackground:true, providerIssue:providerIssue||'unconfirmed'})
    };
    const choices = unknown.length ? ['VERIFY_EFFECTS', 'CHECK_RECEIPT'] : ['CHECK_REPLY'];
    if (tasks.length) choices.push('CHECK_TASK');
    if (signed && !unknown.length) choices.push('CHECK_RECEIPT');
    // Only a fixed policy prompt is used, even for an agent with custom tools.
    const body = { requestId: workId, model: config.model, stream: false, max_tokens: signed ? 256 : 24, temperature: 0,
        messages: [
            { role: 'system', content: 'You are the assigned agent checking an interrupted turn. Choose the first manual check. VERIFY_EFFECTS means inspect external changes, CHECK_RECEIPT means match an external receipt, CHECK_TASK means inspect a delegated task, CHECK_REPLY means inspect the original reply. A host return does not confirm a business effect. Never retry or claim success.' },
            { role: 'user', content: 'Output exactly one code from ' + choices.join(', ') + '.' }
        ] };
    let attempted = false;
    await native.runCoreTurn({ workId, workspace, agentAlias: config.agentAlias, signal, fence, textOnly: true,
        observe() {} }, () => chat.executeTurn({ body, signal, recoveryAdvice: true, authorizeProvider: async () => {
            fence();
            if (attempted) throw Error('ADVICE_ALREADY_ATTEMPTED');
            attempted = true;
            return facts;
        } }, sink));
    return choices;
}

module.exports = { advise };
