export default function () {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url.startsWith('https://agent.minimax.cn/mavis/api/v1/models')) return Response.json({ providers: [{ providerId: 'minimax', config: { models: { 'MiniMax-M4': { reasoning: true, limit: { context: 400000, output: 128000 } } } } }] });
    if (!request.url.startsWith('https://agent.minimax.cn/mavis/api/v1/llm')) return original(input, init);
    if (request.headers.get('authorization') !== 'Bearer test-token') throw new Error('wrong bearer header');
    if (!new URL(request.url).pathname.endsWith('/v1/messages')) throw new Error(`wrong path: ${request.url}`);
    const body = await request.json();
    if (body.model !== 'MiniMax-M4' || !Array.isArray(body.messages)) throw new Error('wrong request body');
    const events = [
      ['message_start', {type:'message_start',message:{id:'msg_test',type:'message',role:'assistant',model:'MiniMax-M4',content:[],stop_reason:null,usage:{input_tokens:5,output_tokens:1}}}],
      ['content_block_start', {type:'content_block_start',index:0,content_block:{type:'text',text:''}}],
      ['content_block_delta', {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'mock response'}}],
      ['content_block_stop', {type:'content_block_stop',index:0}],
      ['message_delta', {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:2}}],
      ['message_stop', {type:'message_stop'}],
    ];
    return new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {status:200,headers:{'content-type':'text/event-stream'}});
  };
}
