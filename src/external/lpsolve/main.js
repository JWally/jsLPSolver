/**
 * @file src/external/lpsolve/main.js
 * @description lp_solve CLI integration
 *
 * Wraps the lp_solve command-line solver for use from JavaScript:
 * - Converts JSON model to lp_solve's LP format
 * - Spawns lp_solve process with user-specified options
 * - Parses output back to JSON result format
 *
 * Requires lp_solve binary to be installed and path provided in model.external.binPath.
 * @see http://lpsolve.sourceforge.net/5.5/lp_solve.htm
 */

/*global describe*/
/*global require*/
/*global it*/
/*global console*/
/*global process*/
/*global exports*/
/*global Promise*/

exports.reformat = require("./reformat.js");

/**
 * Parse lp_solve text output into a key-value result object.
 *
 * Filters out zero-valued variables and lines that don't end with a number,
 * then splits each remaining line into variable name and value.
 *
 * @param {string} data - Raw stdout from the lp_solve process.
 * @returns {Record<string, string>} Map of variable names to their string values.
 */
function clean_data(data) {
    //
    // Clean Up
    // And Reformatting...
    //
    // lp_solve escapes line breaks in some outputs; unescape them first.
    data = data.replace(/\\r\\n/g, "\r\n");

    // Normalize CRLF to LF so parsing behaves identically everywhere.
    // lp_solve emits bare LF on Linux/macOS, and splitting on "\r\n" alone
    // collapsed the entire output into a single unparsable line there.
    data = data.replace(/\r\n/g, "\n");

    data = data.split("\n");
    data = data
        .filter(function (x) {
            var rx;

            //
            // Test 1
            rx = new RegExp(" 0$", "gi");
            if (rx.test(x) === true) {
                return false;
            }

            //
            // Test 2
            rx = new RegExp("\\d$", "gi");
            if (rx.test(x) === false) {
                return false;
            }

            return true;
        })
        .map(function (x) {
            return x.split(/\:{0,1} +(?=\d)/);
        })
        .reduce(function (o, k, i) {
            o[k[0]] = k[1];
            return o;
        }, {});

    return data;
}

// Exported for testing: lp_solve output parsing is line-ending sensitive and
// is otherwise only reachable by spawning the real binary.
exports.clean_data = clean_data;

/**
 * Solve a model using the lp_solve CLI binary.
 *
 * Converts the JSON model to LP format, writes it to a temp file, executes
 * lp_solve with the specified arguments, and parses the output.
 *
 * @param {object} model - The model definition with `external.binPath`, `external.args`, and `external.tempName`.
 * @returns {Promise<Record<string, string>>} Resolves with variable values on success; rejects with error details.
 */
exports.solve = function (model) {
    //
    return new Promise(function (res, rej) {
        //
        // Exit if we're in the browser...
        //
        if (typeof window !== "undefined") {
            rej("Function Not Available in Browser");
        }
        //
        // Convert JSON model to lp_solve format
        //
        var data = require("./reformat.js")(model);

        if (!model.external) {
            rej(
                "Data for this function must be contained in the 'external' attribute. Not seeing anything there."
            );
        }

        //
        // In the args, they *SHALL* have provided an executable
        // path to the solver they're piping the data into
        //
        if (!model.external.binPath) {
            rej("No Executable | Binary path provided in arguments as 'binPath'");
        }

        //
        // They also need to provide an arg_array
        //
        if (!model.external.args) {
            rej("No arguments array for cli | bash provided on 'args' attribute");
        }

        //
        // They also need a tempName so we know where to store
        // the temp file we're creating...
        //
        if (!model.external.tempName) {
            rej(
                "No 'tempName' given. This is necessary to produce a staging file for the solver to operate on"
            );
        }

        //
        // To my knowledge, in Windows, you cannot directly pipe text into
        // an exe...
        //
        // Thus, our process looks like this...
        //
        // 1.) Convert a model to something an external solver can use
        // 2.) Save the results from step 1 as a temp-text file
        // 3.) Pump the results into an exe | whatever-linux-uses
        // 4.)
        //
        //

        var fs = require("fs");

        fs.writeFile(model.external.tempName, data, function (fe, fd) {
            if (fe) {
                rej(fe);
            } else {
                //
                // So it looks like we wrote to a file and closed it.
                // Neat.
                //
                // Now we need to execute our CLI...
                var exec = require("child_process").execFile;

                //
                // Put the temp file name in the args array...
                //
                model.external.args.push(model.external.tempName);

                exec(model.external.binPath, model.external.args, function (e, data) {
                    if (e) {
                        if (e.code === 1) {
                            res(clean_data(data));
                        } else {
                            var codes = {
                                "-2": "Out of Memory",
                                1: "SUBOPTIMAL",
                                2: "INFEASIBLE",
                                3: "UNBOUNDED",
                                4: "DEGENERATE",
                                5: "NUMFAILURE",
                                6: "USER-ABORT",
                                7: "TIMEOUT",
                                9: "PRESOLVED",
                                25: "ACCURACY ERROR",
                                255: "FILE-ERROR",
                            };

                            var ret_obj = {
                                code: e.code,
                                meaning: codes[e.code],
                                data: data,
                            };

                            rej(ret_obj);
                        }
                    } else {
                        // And finally...return it.
                        res(clean_data(data));
                    }
                });
            }
        });
    });
};

/*
model.external = {
    "binPath": "C:/lpsolve/lp_solve.exe",
    "tempName": "C:/temp/out.txt",
    "args": [
        "-S2"
    ]
    
}

*/
