export function onRequestGet({ request, env }) {
  return env.RECOMMENDATIONS.fetch(request);
}
