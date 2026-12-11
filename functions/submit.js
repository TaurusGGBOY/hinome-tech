export function onRequestPost({ request, env }) {
  return env.RECOMMENDATIONS.fetch(request);
}
