const router=require('express').Router();
const {query}=require('../../config/db');
const asyncHandler=require('../../utils/asyncHandler');
const AppError=require('../../utils/AppError');
const {key,FIELDS,findAddressSuggestions}=require('../../services/addressSuggestionService');
const rateLimit=require('express-rate-limit');
const suggestionLimiter=rateLimit({windowMs:60000,max:120,standardHeaders:true,legacyHeaders:false});
// Public registration needs this too. Only shared location labels are exposed;
// no patient identifiers, counts, contacts or full patient addresses.
router.get('/',suggestionLimiter,asyncHandler(async(req,res)=>{
    const field=String(req.query.field||'');
    if(!FIELDS.has(field))throw new AppError('Invalid address field',400);
    const search=key(req.query.q),state=key(req.query.state),city=key(req.query.city);
    const country=req.query.country===undefined?'india':key(req.query.country);
    if(!search && field!=='country_name' && field!=='state_name')return res.json({success:true,data:[]});
    if(country.length>100||search.length>150||state.length>100||city.length>100)throw new AppError('Invalid address search',400);
    const rows=await findAddressSuggestions(query,{field,search,state,city,country});
    return res.json({success:true,data:rows.map(row=>row.display_value)});
}));
module.exports=router;
