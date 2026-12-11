export default {
  fetch(request, env) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/feishu/card-callback') {
      return new Response('Not found', { status: 404 });
    }
    return env.RECOMMENDATIONS.fetch(request);
  },
};
