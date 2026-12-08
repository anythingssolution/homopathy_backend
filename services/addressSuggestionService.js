const clean = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
const key = value => clean(value).toLowerCase();
const FIELDS = new Set(['country_name','state_name','city', 'area_name', 'vidhan_sabha']);
const addressEntries = patient => {
    const state = clean(patient.state_name), city = clean(patient.city);
    if (!state) return [];
    return ['city','vidhan_sabha','area_name'].flatMap(field => {
        const value = clean(patient[field]);
        if (!value || (field === 'area_name' && !city)) return [];
        const cityScope = field === 'area_name' ? city : '';
        return [{ field, value, state, city:cityScope, identity:JSON.stringify([field,key(patient.country_name),key(state),key(cityScope),key(value)]) }];
    });
};
const rememberAddress = async (connection, patient) => {
    const country = clean(patient.country_name);
    const state = clean(patient.state_name);
    if (country) {
        const [parent] = await connection.execute(
            'INSERT INTO master_countries (country_name,normalized_name) VALUES (?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)',
            [country,key(country)]);
        if (state) await connection.execute(
            'INSERT INTO master_states (country_id,state_name,normalized_name) VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)',
            [parent.insertId,state,key(state)]);
    }
    const countryKey = patient.country_name === undefined ? 'india' : key(country);
    const entries=addressEntries(patient);
    let cityId=null;
    // Parent city is saved first in the same patient transaction.
    const city=entries.find(row=>row.field==='city');
    if(city){
        const [result]=await connection.execute(`INSERT INTO master_cities (country_key,state_name,city_name,normalized_name)
            VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,[countryKey,key(city.state),city.value,key(city.value)]);
        cityId=result.insertId;
    }
    for (const row of entries) {
        if(row.field==='vidhan_sabha'){
            await connection.execute(`INSERT INTO master_vidhan_sabhas (country_key,state_name,vidhan_sabha_name,normalized_name)
                VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,[countryKey,key(row.state),row.value,key(row.value)]);
        }else if(row.field==='area_name'&&cityId){
            await connection.execute(`INSERT INTO master_areas (city_id,area_name,normalized_name)
                VALUES (?,?,?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,[cityId,row.value,key(row.value)]);
        }
    }
};
const findAddressSuggestions=async(query,{field,search,state,city,country='india'})=>{
    const escaped=search.replace(/[!%_]/g,char=>'!'+char);
    const config={
        country_name:{from:'master_countries m',display:'m.country_name'},
        state_name:{from:'master_states m JOIN master_countries c ON c.id=m.country_id',display:'m.state_name',country:'c.normalized_name'},
        city:{country:'m.country_key',from:'master_cities m',display:'m.city_name',state:'m.state_name'},
        area_name:{country:'c.country_key',from:'master_areas m JOIN master_cities c ON c.id=m.city_id',display:'m.area_name',state:'c.state_name'},
        vidhan_sabha:{country:'m.country_key',from:'master_vidhan_sabhas m',display:'m.vidhan_sabha_name',state:'m.state_name'},
    }[field];
    const conditions=['m.is_active=1',"m.normalized_name LIKE ? ESCAPE '!'"];
    const params=[escaped+'%'];
    if(field==='area_name'||field==='state_name')conditions.push('c.is_active=1');
    if(config.country && country){conditions.push(`${config.country}=?`);params.push(country);}
    if(state && config.state){conditions.push(`${config.state}=?`);params.push(state);}
    if(field==='area_name'&&city){conditions.push('c.normalized_name=?');params.push(city);}
    const limit = !search && field === 'state_name' ? 100 : 8;
    return query(`SELECT MIN(${config.display}) AS display_value FROM ${config.from} WHERE ${conditions.join(' AND ')}
        GROUP BY m.normalized_name ORDER BY m.normalized_name ASC LIMIT ${limit}`,params);
};
const rememberPatientAddress = async (connection, patientId) => {
    const [rows] = await connection.execute("SELECT area_name,city,vidhan_sabha,state_name,country_name FROM master_users WHERE id=? AND role='PAT'",[patientId]);
    if(rows[0]) await rememberAddress(connection,rows[0]);
};
module.exports={clean,key,FIELDS,addressEntries,rememberAddress,rememberPatientAddress,findAddressSuggestions};
