import { MODEL, MAX_AI_ITEMS, VERSION, readJson, recommendations, validateOrders, deadline } from './contract.js';

// No DB, identity service, credentials, tools, outgoing fetch or logging. Service binding only.
export default {
  async fetch(request, env) {
    const reply = (body, status=200) => Response.json(body, {status, headers:{'Cache-Control':'no-store'}});
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/analyze') return reply({ok:false},404);
    let candidates;
    try { candidates = recommendations(await readJson(request)).slice(0, MAX_AI_ITEMS); }
    catch { return reply({ok:false, error:'INVALID_ANALYSIS_INPUT'},400); }
    let orders = candidates.map(c => c.codes), mode = 'rules';
    if (env.ENABLE_AI === 'true' && env.AI && candidates.length) {
      try {
        // Even the permitted institution name and member number are unnecessary for wording.
        const result = await deadline(env.AI.run(MODEL, {
          messages: [
            {role:'system', content:'For each item, order its supplied reason codes so a welfare staff member sees the most useful follow-up evidence first. Do not add or remove codes. Return ONLY JSON {"orders":[["code",...],...]}, one array per input item in unchanged item order. Do not infer diagnoses, names, contact success, or consultation need. No prose.'},
            {role:'user', content:JSON.stringify(candidates.map(c => {
              // Staff email is permitted in the service contract, but not needed by the model.
              const {lastContactBy, ...metrics} = c.metrics;
              return {metrics, codes:c.codes};
            }))},
          ], max_tokens:1200, temperature:0.2,
          response_format:{type:'json_object'},
        }));
        const response=result?.response;
        if (response == null || JSON.stringify(response).length > 12000) throw new Error('INVALID_AI_OUTPUT');
        orders = validateOrders(typeof response==='string'?JSON.parse(response):response, candidates);
        mode = 'ai';
      } catch { mode = 'fallback'; } // Never echo model output or provider errors.
    }
    return reply({ok:true, version:VERSION, mode, orders});
  }
};
