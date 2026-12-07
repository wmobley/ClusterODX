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
const fs = require('fs');
const async = require("async");
const logger = require('./logger');
const nodes = require('./nodes');

let routes = null;

// TODO: use redis to have a shared routing table
// accessible from multiple proxies

// The route table maps taskIDs to nodes and task owners (via token)

module.exports = {
    initialize: async function(){
        routes = await this.loadFromDisk();

        const cleanup = () => {
            const expires = 1000 * 60 * 60 * 24 * 5; // 5 days

            Object.keys(routes).forEach(taskId => {
                if ((routes[taskId].accessed + expires) < (new Date()).getTime()){
                    delete(routes[taskId]);
                }
            });

            this.saveToDisk();
        };

        cleanup();
        setInterval(cleanup, 1000 * 60 * 60);

        logger.info(`Loaded ${Object.keys(routes).length} routes`);
    },

    add: async function(taskId, node, token){
        if (!node) throw new Error("Node is not valid");
        if (!taskId) throw new Error("taskId is not valid");

        routes[taskId] = {
            node,
            token,
            accessed: new Date().getTime()
        };

        this.saveToDisk();
    },

    lookup: async function(taskId){
        const entry = routes[taskId];
        if (entry){
            entry.accessed = new Date().getTime();
            return entry;
        }

        return null;
    },

    // Remove a single route. Deletion is synchronous; callers that batch several
    // removals pass { persist: false } and call saveToDisk once.
    remove: async function(taskId, { persist = true } = {}){
        if (!routes || !Object.prototype.hasOwnProperty.call(routes, taskId)) return false;
        delete(routes[taskId]);
        if (persist) await this.saveToDisk();
        return true;
    },

    removeByNode: async function(node){
        if (!node) return;

        const routesForNode = await this.findByNode(node);
        for (let taskId in routesForNode){
            delete(routes[taskId]);
        }

        this.saveToDisk();
    },

    findByNode: async function(node = null){
        if (!node) return routes;
        else{
            const result = {};
            for (let taskId in routes){
                if (routes[taskId].node === node){
                    result[taskId] = routes[taskId];
                }
            }
            return result;
        }
    },

    findByToken: async function(token, activeOnly = false){
        return this.findWhere(taskId => routes[taskId].token === token, activeOnly);
    },

    // Routes whose task id satisfies `predicate`; with activeOnly, routes whose
    // worker no longer knows the task are left out.
    findWhere: async function(predicate, activeOnly = false){
        const result = {};
        for (let taskId in routes){
            if (predicate(taskId)){
                result[taskId] = routes[taskId];
            }
        }
        if (!activeOnly) return result;

        // Actually ping the node for these tasks and filter out
        // inactive / deleted / stale ones
        return new Promise((resolve) => {
            async.each(Object.keys(result), (taskId, cb) => {
                (routes[taskId]).node.taskInfo(taskId).then((taskInfo) => {
                    if (taskInfo.error) delete(result[taskId]);
                    cb();
                });
            }, () => {
                resolve(result);
            });
        });
    },

    lookupNode: async function(taskId){
        const entry = await this.lookup(taskId);
        if (entry) return entry.node;

        return null;
    },

    lookupToken: async function(taskId){
        const entry = await this.lookup(taskId);
        if (entry) return entry.token;

        return null;
    },

    saveToDisk: async function(){
        return new Promise((resolve, reject) => {
            // Owner-only access (a mode applies to a new file; chmod covers an existing one).
            fs.writeFile('data/routes.json', JSON.stringify(routes), { mode: 0o600 }, (err) => {
                if (err){
                    logger.warn(`Cannot save routes to disk: ${err.message}`);
                    reject(err);
                }else{
                    fs.chmod('data/routes.json', 0o600, () => resolve());
                }
            });
        });
    },

    loadFromDisk: async function(){
        return new Promise((resolve, reject) => {
            fs.exists("data/routes.json", (exists) => {
                if (exists){
                    fs.readFile("data/routes.json", (err, json) => {
                        if (err){
                            logger.warn(`Cannot read routes from disk: ${err.message}`);
                            reject(err);
                        }else{
                            const content = JSON.parse(json);
                            const deleteList = [];

                            // Create Node class instances
                            for (let key of Object.keys(content)){
                                if (content[key].node){
                                    let cn = content[key].node;
                                    let n = nodes.find(n => n.hostname() === cn.hostname && n.port() === cn.port);
                                    if (n){
                                        content[key].node = n;
                                    }else{
                                        // Delete routes for which a node does not exist
                                        deleteList.push(key);
                                    }
                                }
                            }

                            deleteList.forEach(d => delete(content[d]));

                            resolve(content);
                        }
                    });
                }else{
                    resolve({});
                }
            });
        });
    },

    cleanup: async function(){
        try{
            await this.saveToDisk();
            logger.info("Saved routes to disk");
        }catch(e){
            logger.warn(e);
        }
    }
};
