#!/usr/bin/env node
/** Check launch discovery and event amounts against a pinned SuiPump launch on mainnet. */
import { startServer, gql, checker } from './lib/mcp-client.mjs';

const ROOT = '0xb205fea41ccedac051bc66498e6ca68cb802c4a6ea06da12e524bed09c80d9b0';
const SUBJECTS = (process.env.LAUNCH_SUBJECTS ?? '0x1efcc3037dcd3b0715e064896d4e45bcde85a517f9ca8d8a88de0f74c3967e76::suipump::SUIPUMP')
 .split(',')
 .map((s) => s.trim())
 .filter(Boolean);
const { ck, finish } = checker();
const server = await startServer({ name: 'launch-pass' });
try {
 for (const coin of SUBJECTS) {
  const curveResult = await gql('query($type:String!){objects(filter:{type:$type},first:2){nodes{address asMoveObject{contents{type{repr}}}}pageInfo{hasNextPage}}}', { type: `${ROOT}::bonding_curve::Curve<${coin}>` });
  const curve = curveResult.objects?.nodes?.[0]?.address;
  ck(`pinned launch ${coin} has one curve object`, Boolean(curve && curveResult.objects.nodes.length === 1 && !curveResult.objects.pageInfo.hasNextPage));
  if (!curve) continue;

  const creation = await gql('query($id:SuiAddress!){objectVersions(address:$id,first:1){nodes{previousTransaction{digest sender{address} effects{events(first:50){nodes{contents{type{repr} json}}pageInfo{hasNextPage}}}}}}}', { id: curve });
  const created = creation.objectVersions?.nodes?.[0]?.previousTransaction;
  const rawCreation = created?.effects?.events?.nodes?.find((e) => e.contents?.type?.repr?.endsWith('::bonding_curve::CurveCreated') && e.contents.json?.curve_id === curve);
  ck('curve, creator and creation event are readable from raw chain data', Boolean(created?.digest && created.sender?.address && rawCreation));

  const msg = await server.callRaw('analyze_launch', { coin_type: coin, max_pages: 20 }, 180000);
  const result = JSON.parse(msg.result?.content?.[0]?.text ?? '{}');
  ck('analyze_launch returns buyers for the pinned launch', Boolean(!result.error && result.discovered_buyers?.length));
  if (result.error || !result.discovered_buyers?.length) continue;

  ck('curve, creator, creation transaction match raw event', result.creator?.curve_id === curve && result.creator?.creation_tx === created.digest && result.creator?.address === created.sender?.address);
  const first = result.discovered_buyers.find((b) => b.buy_events?.length)?.buy_events[0];
  ck('analyze_launch reports a first buy event', Boolean(first?.digest));
  if (!first?.digest) continue;

  const transaction = await gql('query($digest:String!){transaction(digest:$digest){effects{events(first:50){nodes{contents{type{repr} json}}}}}}', { digest: first.digest });
  const chainEvent = transaction.transaction?.effects?.events?.nodes?.find((e) => e.contents?.type?.repr?.endsWith('::bonding_curve::TokensPurchased') && e.contents.json?.curve_id === curve && e.contents.json?.buyer);
  ck('first buyer event amount equals independent raw event', Boolean(chainEvent && String(Number(chainEvent.contents.json.sui_in) / 1e9) === String(first.sui_in) && String(Number(chainEvent.contents.json.tokens_out) / 10 ** result.token.decimals) === String(first.tokens_out)));
  ck('every buyer has a status and coverage', result.discovered_buyers.every((b) => ['core', 'micro_cluster', 'unclustered'].includes(b.status) && typeof b.coverage?.complete === 'boolean'));
 }
 finish();
} finally { server.stop(); }
