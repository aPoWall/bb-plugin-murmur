// Server-only plugin adapter. Model fields never establish caller identity.
import {lstatSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
const NATIVE_CONFIG_DIR=join(homedir(),'.config','murmur');
export const ROOT_ISSUER=process.env.MURMUR_NATIVE_ISSUER_FILE??join(NATIVE_CONFIG_DIR,'native-issuer.mjs');
export const TOOL='murmur_codex_send';
const fail=code=>{throw Error('native_reply:'+code);};
export function nativeReplyConfiguration(context,issuer) {
  try{return {tools:context.provider.id==='codex'&&issuer.canExpose(context)===true?[TOOL]:[],skills:['murmur']};}
  catch{return {tools:[],skills:['murmur']};}
}

function capability(ctx) {
  const cap=ctx?.experimental_nativeSession;
  if(cap?.version!==1||cap.capability!==TOOL||typeof cap.assertCurrent!=='function'||typeof cap.consumeBeforeEffect!=='function')fail('unattested_caller');
  const claims=cap.assertCurrent(ctx);
  if(claims.provider!=='codex'||claims.actor!==(process.env.MURMUR_NATIVE_ACTOR??'Agent')||claims.profileId!=='murmur-codex-reply'||!Number.isSafeInteger(claims.nativeSerial)||claims.nativeSerial<1)fail('wrong_native_profile');
  return {cap,claims};
}
function requestOf(input) {
  if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['approvalId','text','mode'].includes(k)))fail('invalid_request');
  if(typeof input.approvalId!=='string'||input.approvalId.length<1||input.approvalId.length>160||input.text!==undefined&&(typeof input.text!=='string'||input.text.length<1||Buffer.byteLength(input.text)>24576)||!['check','send',undefined].includes(input.mode))fail('invalid_request');
  return {approvalId:input.approvalId,...input.text===undefined?{}:{text:input.text},mode:input.mode};
}
export function createNativeReplyHandler({issuer,ownerTransfers}) {
  if(typeof issuer?.prepare!=='function'||typeof issuer?.enqueue!=='function'||typeof ownerTransfers?.assertNativeOwner!=='function'||typeof ownerTransfers?.assertScopedOwner!=='function'||typeof issuer?.prepareScoped!=='function'||typeof issuer?.enqueueScoped!=='function'||typeof issuer?.prepareInitial!=='function'||typeof issuer?.enqueueInitial!=='function'||typeof issuer?.prepareExact!=='function'||typeof issuer?.enqueueExact!=='function'||typeof ownerTransfers?.assertInitialSend!=='function'||typeof ownerTransfers?.registerInitialResponse!=='function')fail('missing_dependencies');
  return async function execute(input,ctx) {
    const request=requestOf(input),{cap,claims}=capability(ctx);
    const scoped=request.approvalId.startsWith('scoped:'),initial=request.approvalId.startsWith('initial:'),exact=request.approvalId.startsWith('exact:');
    const prepared=initial?await issuer.prepareInitial(request,claims):exact?await issuer.prepareExact(request,claims):scoped?await issuer.prepareScoped(request,claims):await issuer.prepare(request,claims);
    const approval=prepared?.approval;
    if(!approval||approval.threadId!==claims.threadId||approval.id!==request.approvalId||typeof approval.conversationId!=='string'||(!initial&&typeof approval.incomingMsgId!=='string')||(initial&&'incomingMsgId' in approval)||!['undefined','string'].includes(typeof approval.transferId)&&approval.transferId!==null)fail('issuer_scope_mismatch');
    if((scoped&&approval.userEventSeq!==8388)||(exact&&![12879,15535,19606].includes(approval.userEventSeq))||(initial&&(approval.userEventSeq!==1362||approval.ownerThreadId===claims.threadId)))fail('issuer_scope_mismatch');
    if(initial){
      const initiator=await ownerTransfers.assertInitialSend({conversationId:approval.conversationId,initiatorThreadId:claims.threadId,ownerThreadId:approval.ownerThreadId,transferId:approval.transferId,
        expectedBindingSha256:approval.expectedBindingSha256,expectedExportedBindingSha256:approval.expectedExportedBindingSha256,ownershipRevision:approval.ownershipRevision,expiresAt:approval.expiresAt,authoritySeq:approval.userEventSeq});
      const revision=initiator?.revision;
      if(!Number.isSafeInteger(revision)||revision<1||revision!==approval.ownershipRevision||typeof initiator.assertCurrent!=='function'||initiator.assertCurrent()!==true)fail('initial_authority_changed');
      cap.assertCurrent(ctx);
      if(input.mode!=='send')return JSON.stringify({status:'checked',enqueued:false,delivered:false,approvalId:approval.id,actor:claims.actor,profileId:claims.profileId,nativeSerial:claims.nativeSerial,ownershipRevision:revision,payloadSha256:prepared.payloadSha256,outboundMsgId:prepared.outboundMsgId});
      ownerTransfers.registerInitialResponse({outboundMsgId:approval.outboundMsgId,conversationId:approval.conversationId,sender:approval.recipient,threadId:claims.threadId,laneId:'initial-response:'+approval.outboundMsgId,expiresAt:approval.expiresAt});
      let committed=false;
      const result=await issuer.enqueueInitial(prepared,{initiator,beforeCommit:()=>{
        if(committed)fail('commit_callback_reused');
        if(initiator.assertCurrent()!==true)fail('initial_authority_changed');
        const fresh=cap.consumeBeforeEffect(ctx);committed=true;return fresh;
      }});
      if(!committed)fail('issuer_skipped_commit_callback');
      return JSON.stringify({...result,delivered:false});
    }
    if(exact){
      const ownerArgs={conversationId:approval.conversationId,threadId:claims.threadId,replyTo:approval.incomingMsgId,transferId:approval.transferId,expectedBindingSha256:approval.expectedBindingSha256,expectedIncomingSender:approval.incomingSender,expiresAt:approval.expiresAt};
      const owner=[15535,19606].includes(approval.userEventSeq)&&approval.ownerMethod==='scoped'?await ownerTransfers.assertScopedOwner({...ownerArgs,authoritySeq:8388}):await ownerTransfers.assertNativeOwner(ownerArgs);
      const revision=owner?.revision;
      if(!Number.isSafeInteger(revision)||revision<0||revision!==approval.ownershipRevision||typeof owner.assertCurrent!=='function'||owner.assertCurrent()!==true)fail('owner_revision_changed');
      const ownership=Object.freeze({threadId:owner.threadId,conversationId:owner.conversationId,incomingMsgId:owner.incomingMsgId,revision:owner.revision,expiresAt:owner.expiresAt,bindingSha256:owner.bindingSha256});
      cap.assertCurrent(ctx);
      if(input.mode!=='send')return JSON.stringify({status:'checked',enqueued:false,delivered:false,approvalId:approval.id,actor:claims.actor,profileId:claims.profileId,nativeSerial:claims.nativeSerial,ownershipRevision:revision,payloadSha256:prepared.payloadSha256,outboundMsgId:prepared.outboundMsgId});
      let committed=false;
      const result=await issuer.enqueueExact(prepared,{ownership,beforeCommit:()=>{if(committed)fail('commit_callback_reused');if(owner.assertCurrent()!==true)fail('owner_revision_changed');const fresh=cap.consumeBeforeEffect(ctx);committed=true;return fresh;}});
      if(!committed)fail('issuer_skipped_commit_callback');
      return JSON.stringify({...result,delivered:false});
    }
    const assertOwner=scoped?ownerTransfers.assertScopedOwner:ownerTransfers.assertNativeOwner;
    const owner=await assertOwner({conversationId:approval.conversationId,threadId:claims.threadId,replyTo:approval.incomingMsgId,transferId:approval.transferId,
      expectedBindingSha256:approval.expectedBindingSha256,expectedIncomingSender:approval.incomingSender,expiresAt:approval.expiresAt,...(scoped?{authoritySeq:approval.userEventSeq}:{})});
    const revision=owner?.revision;
    if(!Number.isSafeInteger(revision)||revision<0||revision!==approval.ownershipRevision||typeof owner.assertCurrent!=='function'||owner.assertCurrent()!==true)fail('owner_revision_changed');
    const ownership=Object.freeze({threadId:owner.threadId,conversationId:owner.conversationId,incomingMsgId:owner.incomingMsgId,
      revision:owner.revision,expiresAt:owner.expiresAt,bindingSha256:owner.bindingSha256});
    cap.assertCurrent(ctx);
    if(input.mode!=='send')return JSON.stringify({status:'checked',enqueued:false,delivered:false,approvalId:approval.id,actor:claims.actor,profileId:claims.profileId,nativeSerial:claims.nativeSerial,ownershipRevision:revision,...(scoped?{draftPersisted:prepared.draftPersisted===true,payloadSha256:prepared.payloadSha256,outboundMsgId:prepared.outboundMsgId}:{})});
    let committed=false;
    const enqueue=scoped?issuer.enqueueScoped:issuer.enqueue;
    const result=await enqueue(prepared,{ownership,beforeCommit:()=>{
      if(committed)fail('commit_callback_reused');
      if(owner.assertCurrent()!==true)fail('owner_revision_changed');
      const fresh=cap.consumeBeforeEffect(ctx);committed=true;return fresh;
    }});
    if(!committed)fail('issuer_skipped_commit_callback');
    // An outbox receipt is not a delivery acknowledgement.
    return JSON.stringify({...result,delivered:false});
  };
}

const ROOT_MANIFEST=process.env.MURMUR_NATIVE_MANIFEST_FILE??join(NATIVE_CONFIG_DIR,'module-manifest.json');
function sealedFile(path) {
 for(let p=path;;p=dirname(p)){const stat=lstatSync(p);if(stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o022))fail('unsealed_issuer');if(p==='/')break;}
 const stat=lstatSync(path);if(!stat.isFile()||stat.size>2*1024*1024)fail('unsealed_issuer');
}
function issuerModuleUrl() {
 sealedFile(ROOT_ISSUER);sealedFile(ROOT_MANIFEST);
 const manifest=JSON.parse(readFileSync(ROOT_MANIFEST,'utf8')),pin=manifest.version===1?manifest.files?.[ROOT_ISSUER]:null;
 if(typeof pin!=='string'||!/^[a-f0-9]{64}$/.test(pin))fail('issuer_self_pin_missing');
 const actual=createHash('sha256').update(readFileSync(ROOT_ISSUER)).digest('hex');
 if(actual!==pin)fail('issuer_self_pin_mismatch');
 return ROOT_ISSUER+'?sha256='+pin;
}

export async function registerNativeCodexReply(bb,{z,ownerTransfers}) {
  let issuer;
  try {
    const module=await import(issuerModuleUrl());issuer=await module.createNativeReplyIssuer({ownerTransfers});
    if(typeof issuer?.canExpose!=='function')fail('missing_issuer_policy');
  } catch {
    bb.log.warn('Native Codex Murmur sender remains disabled: protected issuer unavailable');
    return {registered:false};
  }
  const execute=createNativeReplyHandler({issuer,ownerTransfers});
  bb.agents.registerTool({name:TOOL,description:'Проверить или отправить точный заранее разрешённый ответ Murmur. По умолчанию только проверка.',
    parameters:z.object({approvalId:z.string().min(1).max(160),text:z.string().min(1).max(24576).optional(),mode:z.enum(['check','send']).default('check')}).strict(),execute});
  bb.agents.configure(context=>nativeReplyConfiguration(context,issuer));
  return {registered:true};
}
