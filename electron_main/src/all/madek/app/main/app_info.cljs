(ns madek.app.main.app-info
  "Load Resources/info.yml (or app-dir/info.yml) for version + feature flags."
  (:require
    [cljs.nodejs :as nodejs]
    [clojure.string :as string]))

(def fs (nodejs/require "fs"))
(def path (nodejs/require "path"))

(defn- parse-scalar [raw]
  (let [s (string/trim (str raw))]
    (cond
      (re-matches #"(?i)true|yes" s) true
      (re-matches #"(?i)false|no" s) false
      (re-matches #"(?i)null|~" s) nil
      (re-matches #"-?\d+" s) (js/parseInt s 10)
      (re-matches #"-?\d+\.\d+" s) (js/parseFloat s)
      (and (>= (count s) 2)
           (or (and (string/starts-with? s "\"") (string/ends-with? s "\""))
               (and (string/starts-with? s "'") (string/ends-with? s "'"))))
      (subs s 1 (dec (count s)))
      :else s)))

(defn parse-simple-yaml
  "Tiny YAML subset: top-level maps of maps with scalar values."
  [text]
  (when (seq text)
    (let [lines (->> (string/split-lines text)
                     (map #(string/replace % #"#.*$" ""))
                     (map string/trimr)
                     (remove string/blank?))]
      (loop [lines lines
             section nil
             acc {}]
        (if-let [line (first lines)]
          (cond
            (re-matches #"^([A-Za-z0-9_-]+):\s*$" line)
            (let [[_ k] (re-matches #"^([A-Za-z0-9_-]+):\s*$" line)
                  sk (keyword k)]
              (recur (rest lines) sk (assoc acc sk (or (get acc sk) {}))))

            (re-matches #"^([A-Za-z0-9_-]+):\s+(.+)$" line)
            (let [[_ k v] (re-matches #"^([A-Za-z0-9_-]+):\s+(.+)$" line)
                  sk (keyword k)]
              (if section
                (recur (rest lines) section
                       (assoc-in acc [section sk] (parse-scalar v)))
                (recur (rest lines) nil
                       (assoc acc sk (parse-scalar v)))))

            (re-matches #"^\s+([A-Za-z0-9_-]+):\s*(.*)$" line)
            (let [[_ k v] (re-matches #"^\s+([A-Za-z0-9_-]+):\s*(.*)$" line)
                  sk (keyword k)]
              (if (and section (seq (string/trim (str v))))
                (recur (rest lines) section
                       (assoc-in acc [section sk] (parse-scalar v)))
                (recur (rest lines) section acc)))

            :else
            (recur (rest lines) section acc))
          acc)))))

(defn- read-file [file-path]
  (try
    (when (.existsSync fs file-path)
      (.readFileSync fs file-path "utf8"))
    (catch :default _ nil)))

(defn resolve-info-path
  "Prefer Resources/info.yml (editable outside asar), then app-dir/info.yml."
  [resources-dir app-dir]
  (let [candidates (cond-> []
                     (seq resources-dir)
                     (conj (.resolve path resources-dir "info.yml"))
                     (seq app-dir)
                     (conj (.resolve path app-dir "info.yml")))]
    (some (fn [p] (when (.existsSync fs p) p)) candidates)))

(defn load
  ([resources-dir app-dir]
   (load resources-dir app-dir nil))
  ([resources-dir app-dir file-path]
   (let [path* (or file-path (resolve-info-path resources-dir app-dir))
         raw (when path* (read-file path*))
         data (or (parse-simple-yaml raw) {})]
     {:path path*
      :raw data
      :versions (or (:versions data) {})
      :config (or (:config data) {})})))

(defn performance-view?
  "True when config.performance-view is enabled."
  [info]
  (boolean (get-in info [:config :performance-view])))
