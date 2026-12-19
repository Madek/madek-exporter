(ns madek.app.main.output-redactor-test
  (:require [madek.app.main.output-redactor :as r]))

(defn- run [chunks secret]
  (let [{:keys [push flush]} (r/make-redactor (constantly secret))]
    (str (apply str (map push chunks)) (flush))))

(defn- check [label expected actual]
  (when-not (= expected actual)
    (println "FAIL" label (pr-str expected) (pr-str actual))
    (.exit js/process 1)))

(defn -main [& _]
  (let [secret "s3cret-jvm-password"
        text (str "pw " secret " end")]
    (doseq [cut (range 1 (count text))]
      (check (str "split at " cut) "pw ***redacted*** end"
             (run [(subs text 0 cut) (subs text cut)] secret)))
    (check "three chunks" "a ***redacted*** b"
           (run ["a s3cret-" "jvm-pass" "word b"] secret))
    (check "plain text passes through" "hello world" (run ["hello " "world"] secret))
    (check "empty secret" "abc" (run ["a" "bc"] "")))
  (println "output-redactor-test OK"))

(set! *main-cli-fn* -main)
