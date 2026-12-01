import {z} from 'zod';
import {boundedText} from './resend.mjs';
import {requestLimiter} from './notifications.mjs';

const submission = z.object({
  id:z.string().uuid(),
  verdict:z.enum(['arrived','false-alarm','wrong']),
  view:z.enum(['simple','map']),
  stop:z.enum(['fehren','campus']).nullable().default(null),
  release:z.string().regex(/^[0-9a-f]{7,40}$/).nullable().default(null),
});

// The app's verdicts, in the words /debug uses for the same thing.
export const riderKinds = {arrived:'arrived','false-alarm':'no-bus',wrong:'wrong'};

export function feedbackRoutes(reports,{prediction,commit=null,allowedOrigins=[],now=Date.now}) {
  const allow = requestLimiter({max:10,now});
  return async(req,res)=>{
    if (req.url!=='/api/feedback') return false;
    const respond = (status,body)=>{res.writeHead(status);res.end(JSON.stringify(body));return true;};
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return respond(403,{error:'Origin is not allowed'});
    if (req.method==='OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers','Content-Type');
      return respond(204,null);
    }
    if (req.method!=='POST') return respond(404,{error:'Not found'});
    if (!allow(req)) return respond(429,{error:'Try again later'});
    if (!req.headers['content-type']?.startsWith('application/json')) return respond(415,{error:'Use application/json'});
    let input;
    try {input = submission.parse(JSON.parse(await boundedText(req,2000)));}
    catch {return respond(400,{error:'Invalid feedback'});}
    const {id,verdict,view,stop,release} = input;
    const at = new Date(now()).toISOString();
    try {
      const {report} = reports.add({id,source:'rider',kind:riderKinds[verdict],stop,view,observedAt:at,receivedAt:at,
        context:{collector:{commit,release},prediction:prediction()}});
      return respond(200,{id:report.id});
    } catch {return respond(503,{error:'Feedback storage unavailable'});}
  };
}
