const express=require('express');
const auth=require('../middlewares/authRestaurante');

module.exports=function operationalRegistrationRoutes(registration){
  const router=express.Router();
  router.get('/disponibilidade',auth,(req,res)=>{
    res.set('Cache-Control','no-store').json({automatic:process.env.MOVYO_AUTO_OPERATION_ENROLLMENT==='1' && req.query.ingressProtocol==='2'});
  });
  for(const [path,method] of [['/preparar','prepare'],['/confirmar','confirm'],['/concluir','complete']]){
    router.post(path,auth,async(req,res,next)=>{
      if(method!=='complete' && process.env.MOVYO_AUTO_OPERATION_ENROLLMENT!=='1') {
        return res.status(503).json({code:'ENROLLMENT_PAUSED',mensagem:'Ativação automática temporariamente indisponível.'});
      }
      if(req.role!=='restaurante'||req.jwt?.garcomId)return res.status(403).json({code:'STORE_ADMIN_REQUIRED',mensagem:'Somente a conta administradora pode vincular o servidor.'});
      try{return res.set('Cache-Control','no-store').json(await registration[method](String(req.restauranteId),req.body));}
      catch(error){if(error.status)return res.status(error.status).json({code:error.code,mensagem:error.message});return next(error);}
    });
  }
  router.get('/identidade',auth,async(req,res,next)=>{
    try{
      const id=String(req.restauranteId),credential=await registration.get(id);
      if(!credential)return res.status(404).json({code:'OPERATION_SYNC_NOT_CONFIGURED'});
      if(!['restaurante','garcom'].includes(req.role))return res.status(403).json({code:'STORE_ACCESS_FORBIDDEN'});
      return res.set('Cache-Control','no-store').json({restaurantId:id,writer:credential.writer,storeOrigin:credential.storeOrigin,
        role:req.role,garcomId:req.garcomId||null,permissoes:req.permissoes||{},sessaoVersao:Number(req.restaurante?.sessaoVersao||1)});
    }catch(error){return next(error);}
  });
  return router;
};
