const clean = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
const key = value => clean(value).toLowerCase();
const FIELDS = new Set(['city', 'area_name', 'vidhan_sabha']);
const addressEntries = patient => {
    const state = clean(patient.state_name), city = clean(patient.city);
    if (!state) return [];
    return ['city','vidhan_sabha','area_name'].flatMap(field => {
        const value = clean(patient[field]);
        if (!value || (field === 'area_name' && !city)) return [];
        const cityScope = field === 'area_name' ? city : '';
        return [{ field, value, state, city:cityScope, identity:JSON.stringify([field,key(state),key(cityScope),key(value)]) }];
    });
};
const rememberAddress = async (connection, patient) => {
    const entries=addressEntries(patient);
    let cityId=null;
    // Parent city is saved first in the same patient transaction.
    const city=entries.find(row=>row.field==='city');
    if(city){
        const [result]=await connection.execute(`INSERT INTO master_cities (state_name,city_name,normalized_name)
            VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,[key(city.state),city.value,key(city.value)]);
        cityId=result.insertId;
    }
    for (const row of entries) {
        if(row.field==='vidhan_sabha'){
            await connection.execute(`INSERT INTO master_vidhan_sabhas (state_name,vidhan_sabha_name,normalized_name)
                VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,[key(row.state),row.value,key(row.value)]);
        }else if(row.field==='area_name'&&cityId){
            await connection.execute(`INSERT INTO master_areas (city_id,area_name,normalized_name)
                VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,[cityId,row.value,key(row.value)]);
        }
    }
};
const findAddressSuggestions=async(query,{field,search,state,city})=>{
    const escaped=search.replace(/[!%_]/g,char=>'!'+char);
    const config={
        city:{from:'master_cities m',display:'m.city_name',state:'m.state_name'},
        area_name:{from:'master_areas m JOIN master_cities c ON c.id=m.city_id',display:'m.area_name',state:'c.state_name'},
        vidhan_sabha:{from:'master_vidhan_sabhas m',display:'m.vidhan_sabha_name',state:'m.state_name'},
    }[field];
    const conditions=['m.is_active=1',"m.normalized_name LIKE ? ESCAPE '!'"];
    const params=[escaped+'%'];
    if(field==='area_name')conditions.push('c.is_active=1');
    if(state){conditions.push(`${config.state}=?`);params.push(state);}
    if(field==='area_name'&&city){conditions.push('c.normalized_name=?');params.push(city);}
    return query(`SELECT MIN(${config.display}) AS display_value FROM ${config.from} WHERE ${conditions.join(' AND ')}
        GROUP BY m.normalized_name ORDER BY m.normalized_name ASC LIMIT 8`,params);
};
const rememberPatientAddress = async (connection, patientId) => {
    const [rows] = await connection.execute("SELECT area_name,city,vidhan_sabha,state_name FROM master_users WHERE id=? AND role='PAT'",[patientId]);
    if(rows[0]) await rememberAddress(connection,rows[0]);
};
module.exports={clean,key,FIELDS,addressEntries,rememberAddress,rememberPatientAddress,findAddressSuggestions};
