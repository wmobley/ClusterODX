/**
 *  ClusterODX - A reverse proxy, load balancer and task tracker for NodeODX
 *  Copyright (C) 2018-present WebODM Contributors
 *
 *  This program is free software: you can redistribute it and/or modify
 *  it under the terms of the GNU Affero General Public License as
 *  published by the Free Software Foundation, either version 3 of the
 *  License, or (at your option) any later version.
 *
 *  This program is distributed in the hope that it will be useful,
 *  but WITHOUT ANY WARRANTY; without even the implied warranty of
 *  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *  GNU Affero General Public License for more details.
 *
 *  You should have received a copy of the GNU Affero General Public License
 *  along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
"use strict";

let config = require('../config');
let winston = require('winston');
let fs = require('fs');
let path = require('path');

// Query parameters whose (decoded) name contains "token" are written as REDACTED.
// Names are decoded before they are compared, so encoded spellings are covered too.
const decodeName = (name) => {
    let decoded = name;
    for (let i = 0; i < 3; i++){
        try{
            const next = decodeURIComponent(decoded.replace(/\+/g, ' '));
            if (next === decoded) break;
            decoded = next;
        }catch(_e){
            break;
        }
    }
    return decoded;
};

const redactUrl = (url) => {
    const text = String(url);
    const start = text.indexOf('?');
    if (start === -1) return text;
    const hash = text.indexOf('#', start);
    const query = text.slice(start + 1, hash === -1 ? text.length : hash);
    const redacted = query.split(/([&;])/).map(part => {
        if (part === '&' || part === ';') return part;
        const eq = part.indexOf('=');
        if (eq === -1) return part;
        return /token/i.test(decodeName(part.slice(0, eq))) ? `${part.slice(0, eq)}=REDACTED` : part;
    }).join('');
    return text.slice(0, start + 1) + redacted + (hash === -1 ? '' : text.slice(hash));
};

let accessLog = () => {};

if (config.accessLog.logFile){
    const logPath = path.dirname(config.accessLog.logFile);

    try {
        fs.accessSync(logPath, fs.W_OK);
    } catch (e) {
        console.log( "Access log directory '" + logPath + "' cannot be written to"  );
        throw e;
    }


    let logger = winston.createLogger({ transports: [
            new winston.transports.File({
                format: winston.format.printf(info => `${new Date().toISOString()} ${info.message}`), 
                filename: config.accessLog.logFile,
                json: false,
                maxsize: config.accessLog.maxFileSize,
                maxFiles: 1,
                level: "info"
            })
        ]});

    accessLog = (remoteIp, url) => {
        logger.info(`[${remoteIp}] ${redactUrl(url)}`);
    }
}



accessLog.redactUrl = redactUrl;

module.exports = accessLog;